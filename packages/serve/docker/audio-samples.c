// One M4A on stdin, one positive duration in seconds or "unknown" on stdout.
// This short-lived process accepts no paths. Its own build of libavformat
// has no protocols. A private read/seek cursor handles either moov position.
#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <math.h>
#include <stdio.h>
#include <string.h>
#include <sys/resource.h>
#include <unistd.h>
#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavutil/intreadwrite.h>

#define MIB (1024 * 1024)
#define LIMIT (32 * MIB)
#define MAX_SECONDS 180

static uint8_t input[LIMIT];
static int length, cursor, data_start, data_end;
static double movie_duration, track_duration;

static int bounded(int resource, rlim_t max) {
    struct rlimit limit;
    if (getrlimit(resource, &limit)) return 0;
    if (limit.rlim_max < max) max = limit.rlim_max;
    if (limit.rlim_cur < max) max = limit.rlim_cur;
    limit.rlim_max = limit.rlim_cur = max;
    return setrlimit(resource, &limit) == 0;
}

static int read_bytes(void *unused, uint8_t *out, int count) {
    if (count > length - cursor) count = length - cursor;
    if (count <= 0) return AVERROR_EOF;
    memcpy(out, input + cursor, count);
    cursor += count;
    return count;
}

static int64_t seek_bytes(void *unused, int64_t offset, int whence) {
    if (whence == AVSEEK_SIZE) return length;
    int base = whence == SEEK_SET ? 0 : whence == SEEK_CUR ? cursor : whence == SEEK_END ? length : -1;
    if (base < 0 || offset < -base || offset > length - base) return AVERROR(EINVAL);
    cursor = base + (int)offset;
    return cursor;
}

static int deny_open(AVFormatContext *ctx, AVIOContext **pb, const char *url, int flags, AVDictionary **opts) {
    return AVERROR(EACCES);
}

// Only complete, small sample tables. A demuxer may otherwise accept a
// partial index and return a plausible length for the prefix it could read.
static int sample_table(int start, int end) {
    int sizes = 0, offsets = 0, times = 0, descriptions = 0, chunks = 0;
    for (int at = start; at < end; ) {
        if (end - at < 8) return 0;
        uint32_t size = AV_RB32(input + at);
        if (size < 16 || size > (uint32_t)(end - at)) return 0;
        const uint8_t *type = input + at + 4;
        uint32_t count = AV_RB32(input + at + 12);
        if (!memcmp(type, "stsz", 4)) {
            if (size < 20 || sizes++) return 0;
            uint32_t samples = AV_RB32(input + at + 16);
            if (!samples || samples > 200000 || size != 20 + (count ? 0 : samples * 4)) return 0;
        } else if (!memcmp(type, "stco", 4) || !memcmp(type, "co64", 4)) {
            if (offsets++ || !count || count > 200000 || size != 16 + count * (*type == 's' ? 4 : 8)) return 0;
        } else if (!memcmp(type, "stts", 4)) {
            if (times++ || !count || count > 200000 || size != 16 + count * 8) return 0;
        } else if (!memcmp(type, "stsc", 4)) {
            if (chunks++ || !count || count > 200000 || size != 16 + count * 12) return 0;
        } else if (!memcmp(type, "stsd", 4)) {
            if (descriptions++ || count != 1) return 0;
        }
        at += size;
    }
    return sizes && offsets && times && descriptions && chunks;
}

// Accept one ordinary, unfragmented track and one self-contained data
// reference. Each level must be complete. No extended or open-ended boxes.
static int boxes(int start, int end, int depth) {
    static const char *path[] = {"moov", "trak", "mdia", "minf", "dinf", "dref"};
    int found = 0, tables = 0;
    for (int at = start; at < end; ) {
        if (end - at < 8) return 0;
        uint32_t size = AV_RB32(input + at);
        if (size < 8 || size > (uint32_t)(end - at)) return 0;
        const uint8_t *type = input + at + 4;
        if (depth == 0 && !memcmp(type, "mdat", 4)) {
            if (data_start || size == 8) return 0;
            data_start = at + 8;
            data_end = at + size;
        }
        if (depth == 0 && !memcmp(type, "moof", 4)) return 0;
        if ((depth == 1 && !memcmp(type, "mvhd", 4)) || (depth == 3 && !memcmp(type, "mdhd", 4))) {
            double *duration = depth == 1 ? &movie_duration : &track_duration;
            if (*duration || size < 28 || input[at + 8] != 0) return 0;
            uint32_t scale = AV_RB32(input + at + 20);
            if (!scale) return 0;
            *duration = (double)AV_RB32(input + at + 24) / scale;
            if (*duration <= 0 || *duration > MAX_SECONDS + 0.25) return 0;
        }
        if (depth == 4 && !memcmp(type, "stbl", 4)) {
            if (tables++ || !sample_table(at + 8, at + size)) return 0;
        }
        if (!memcmp(type, path[depth], 4)) {
            if (found++) return 0;
            if (depth == 5) {
                // FullBox, one URL entry, flags=1 (data in this file).
                if (size != 28 || AV_RB32(input + at + 12) != 1 ||
                    AV_RB32(input + at + 16) != 12 || memcmp(input + at + 20, "url ", 4) ||
                    AV_RB32(input + at + 24) != 1) return 0;
            } else if (!boxes(at + 8, at + size, depth + 1)) return 0;
        }
        at += size;
    }
    return found && (depth != 4 || tables);
}

static int formats(void) {
    void *it = NULL;
    const AVInputFormat *demux = av_demuxer_iterate(&it);
    if (!demux || demux != av_find_input_format("mov") || av_demuxer_iterate(&it)) return 0;
    it = NULL;
    const AVCodec *codec = av_codec_iterate(&it);
    if (!codec || codec != avcodec_find_decoder(AV_CODEC_ID_AAC) || av_codec_iterate(&it)) return 0;
    it = NULL;
    if (av_muxer_iterate(&it)) return 0;
    for (int output = 0; output <= 1; output++) {
        it = NULL;
        if (avio_enum_protocols(&it, output)) return 0;
    }
    return 1;
}

// Let the decoder apply priming and skip samples. Never add time for edits
// or gaps in timestamps. SBR may change the sample rate from the one in
// the container, so each decoded frame supplies its own denominator.
static double decode(void) {
    length = fread(input, 1, LIMIT, stdin);
    if (!feof(stdin) || ferror(stdin) || length < 8 || memcmp(input + 4, "ftyp", 4) ||
        !boxes(0, length, 0) || !data_start) return 0;
    AVFormatContext *fmt = avformat_alloc_context();
    uint8_t *buffer = av_malloc(32768);
    if (!fmt || !buffer) return 0;
    fmt->pb = avio_alloc_context(buffer, 32768, 0, NULL, read_bytes, NULL, seek_bytes);
    if (!fmt->pb) return 0;
    fmt->io_open = deny_open;
    fmt->flags |= AVFMT_FLAG_CUSTOM_IO;
    fmt->max_streams = 1;
    fmt->error_recognition = AV_EF_EXPLODE;
    if (avformat_open_input(&fmt, NULL, av_find_input_format("mov"), NULL) < 0 ||
        fmt->nb_streams != 1) return 0;
    AVStream *stream = fmt->streams[0];
    const AVCodecParameters *par = stream->codecpar;
    if (par->codec_type != AVMEDIA_TYPE_AUDIO || par->codec_id != AV_CODEC_ID_AAC ||
        par->codec_tag != MKTAG('m','p','4','a') || stream->duration <= 0 ||
        stream->nb_frames < 1 || stream->nb_frames > 200000) return 0;
    AVCodecContext *decoder = avcodec_alloc_context3(avcodec_find_decoder(AV_CODEC_ID_AAC));
    AVPacket *packet = av_packet_alloc();
    AVFrame *frame = av_frame_alloc();
    if (!decoder || !packet || !frame || avcodec_parameters_to_context(decoder, par) < 0) return 0;
    decoder->thread_count = 1;
    decoder->err_recognition = AV_EF_EXPLODE;
    decoder->pkt_timebase = stream->time_base;
    if (avcodec_open2(decoder, NULL, NULL) < 0) return 0;

    int next = data_start, packets = 0;
    int rate = 0;
    int64_t samples = 0;
    double seconds = 0, previous = 0;
    for (;;) {
        int result = av_read_frame(fmt, packet);
        int flush = result == AVERROR_EOF;
        if (!flush) {
            if (result < 0 || packet->stream_index != 0 || (packet->flags & AV_PKT_FLAG_CORRUPT) ||
                packet->pos != next || packet->size <= 0 || packet->size > data_end - next) return 0;
            next += packet->size;
            packets++;
        }
        if (avcodec_send_packet(decoder, flush ? NULL : packet) < 0) return 0;
        av_packet_unref(packet);
        while ((result = avcodec_receive_frame(decoder, frame)) == 0) {
            if (frame->decode_error_flags || (frame->flags & AV_FRAME_FLAG_CORRUPT) ||
                frame->sample_rate < 8000 || frame->sample_rate > 96000 ||
                frame->ch_layout.nb_channels < 1 || frame->ch_layout.nb_channels > 2 ||
                frame->nb_samples < 1 || frame->nb_samples > 4096) return 0;
            // Sum integer samples within each output rate. Adding thousands
            // of fractional frame durations can put an exact limit over it.
            if (rate != frame->sample_rate) {
                previous = seconds;
                rate = frame->sample_rate;
                samples = 0;
            }
            samples += frame->nb_samples;
            seconds = previous + (double)samples / rate;
            if (seconds > MAX_SECONDS + 0.25) return 0;
            av_frame_unref(frame);
        }
        if (flush) {
            if (result != AVERROR_EOF) return 0;
            break;
        }
        if (result != AVERROR(EAGAIN)) return 0;
    }
    if (next != data_end || packets != stream->nb_frames || seconds <= 0) return 0;
    // A final AAC frame can contain padding. Reject a discrepancy that
    // changes the rounded second or exceeds one short tail of padding.
    double stated = stream->duration * av_q2d(stream->time_base);
    if (!isfinite(stated) || fabs(stated - seconds) > 0.25 || round(stated) != round(seconds)) return 0;
    if (fabs(track_duration - seconds) > 0.25 || fabs(movie_duration - seconds) > 0.25 ||
        round(movie_duration) != round(seconds)) return 0;
    return seconds;
}

// The helper runs under a syscall allowlist, installed before it reads stdin.
// Only standard streams, memory management and the single decoder thread's
// runtime calls are needed. Any failure to install it leaves duration unknown.
static int isolate(void) {
#if defined(__x86_64__)
    const unsigned arch = AUDIT_ARCH_X86_64;
#elif defined(__aarch64__)
    const unsigned arch = AUDIT_ARCH_AARCH64;
#else
#error unsupported audio helper architecture
#endif
#define ALLOW(name) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_##name, 0, 1), \
                    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW)
    struct sock_filter filter[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, arch, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
        ALLOW(read), ALLOW(write), ALLOW(close),
        ALLOW(brk), ALLOW(munmap), ALLOW(mremap), ALLOW(madvise),
        ALLOW(clock_gettime), ALLOW(futex), ALLOW(rt_sigreturn),
        ALLOW(exit), ALLOW(exit_group),
        // mmap is the only call with an argument check. Both target ABIs
        // keep the protection flags in the low word of argument three.
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_mmap, 0, 3),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[2])),
        BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, PROT_EXEC, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
    };
#undef ALLOW
    struct sock_fprog program = { .len = sizeof(filter) / sizeof(*filter), .filter = filter };
    return !prctl(PR_SET_NO_NEW_PRIVS, 1L, 0L, 0L, 0L) &&
           !prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program);
}

int main(int argc, char **argv) {
    alarm(6);
    if (!bounded(RLIMIT_AS, 192 * MIB) || !bounded(RLIMIT_CPU, 4) ||
        !bounded(RLIMIT_CORE, 0) || !bounded(RLIMIT_FSIZE, 0)) return 1;
    if (!isolate()) return 1;
    av_log_set_level(AV_LOG_QUIET);
    av_max_alloc(16 * MIB);
    if (!formats()) return 1;
    if (argc == 2 && !strcmp(argv[1], "--formats")) {
        puts("demuxer=mov decoder=aac protocols=none encoders=none muxers=none");
        return 0;
    }
    if (argc != 1) return 1;
    double seconds = decode();
    if (seconds > 0 && seconds <= MAX_SECONDS) printf("%.6f\n", seconds);
    else puts("unknown");
    return 0;
}
