// Link only in the native image check. Observe the decoder's setup at its first
// input read, including limits which seccomp prevents querying afterwards.
#define _GNU_SOURCE
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/syscall.h>
#include <unistd.h>

static unsigned limits, alarm_seconds;
static size_t allocation;
int __real_setrlimit(int, const struct rlimit *);
unsigned __real_alarm(unsigned);
void __real_av_max_alloc(size_t);
size_t __real_fread(void *, size_t, size_t, FILE *);

int __wrap_setrlimit(int resource, const struct rlimit *limit) {
    int rc = __real_setrlimit(resource, limit);
    if (rc || limit->rlim_cur != limit->rlim_max) return rc;
    if (resource == RLIMIT_CPU && limit->rlim_max <= 4) limits |= 1;
    if (resource == RLIMIT_AS && limit->rlim_max <= 192 * 1024 * 1024) limits |= 2;
    if (resource == RLIMIT_CORE && !limit->rlim_max) limits |= 4;
    if (resource == RLIMIT_FSIZE && !limit->rlim_max) limits |= 8;
    return rc;
}
unsigned __wrap_alarm(unsigned seconds) {
    alarm_seconds = seconds;
    return __real_alarm(seconds);
}
void __wrap_av_max_alloc(size_t bytes) {
    allocation = bytes;
    __real_av_max_alloc(bytes);
}
size_t __wrap_fread(void *ptr, size_t size, size_t count, FILE *stream) {
    if (stream != stdin) return __real_fread(ptr, size, count, stream);
    if (limits != 15 || !alarm_seconds || alarm_seconds > 6 ||
        !allocation || allocation > 16 * 1024 * 1024) _exit(2);
    // Invalid arguments keep the denial checks inert even without a filter.
    if (syscall(SYS_getppid) != -1 || errno != EPERM) _exit(3);
    if (syscall(SYS_socket, -1, -1, 0) != -1 || errno != EPERM) _exit(4);
    if (syscall(SYS_openat, -1, "", 0, 0) != -1 || errno != EPERM) _exit(5);
    if (syscall(SYS_execve, "", NULL, NULL) != -1 || errno != EPERM) _exit(6);
    int flags = MAP_PRIVATE | MAP_ANONYMOUS;
    void *page = mmap(NULL, 4096, PROT_READ | PROT_WRITE, flags, -1, 0);
    if (page == MAP_FAILED || munmap(page, 4096)) _exit(7);
    if (mmap(NULL, 4096, PROT_READ | PROT_EXEC, flags, -1, 0) != MAP_FAILED || errno != EPERM) _exit(8);
    if (mmap(NULL, 4096, PROT_READ | PROT_WRITE | PROT_EXEC, flags, -1, 0) != MAP_FAILED || errno != EPERM) _exit(9);
#if defined(__x86_64__)
    if (getenv("CHECK_COMPAT_ARCH")) {
        // An invalid call through the compatibility ABI must end in SIGSYS.
        __asm__ volatile ("int $0x80" : : "a" (-1) : "memory", "cc");
        _exit(10);
    }
#endif
    _exit(73);
}
