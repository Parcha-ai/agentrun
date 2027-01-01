# Build the Archil image (this folder's Dockerfile) as a Daytona snapshot, with Daytona's Python SDK 0.x (`pip install
# 'daytona<1'`: the names imported here are not at the root of SDK 2.x, which cannot reach a self-hosted Daytona either)
# and its key in DAYTONA_API_KEY, and print the snapshot's name, which a Daytona computer's spec names as its
# image: a Daytona computer with an Archil mount, on a self-hosted target with an Archil egress relay (archilEgress),
# starts from it. The name is
# the recipe's hash (the Dockerfile and the files it copies, install.sh among them), so a changed recipe is
# a new snapshot, and the same recipe is the one built before: Daytona then refuses the name, and the printed name is
# the one to use. Its name is agentrun-box-<the recipe's hash>, and its size is 2 CPUs, 4 GB of memory and a 10 GB disk.
#
# With --gpu H100, the same image as a GPU snapshot: a snapshot carries its own resources, the GPU among them, so its
# sandboxes have one H100 (and daytona-gpu's 16 CPUs, 100 GB of memory and a 400 GB disk), in region earth, Daytona's
# GPU region. Its name is agentrun-archil-gpu-h100-<the recipe's hash>: the provider's gpuSnapshot option takes it, and
# reads the GPU from it. Another type is another snapshot.
#
# The snapshot's entrypoint is the Dockerfile's CMD, named: Daytona's toolbox runs a snapshot's entrypoint as its first
# command, and a snapshot built from a Dockerfile with no ENTRYPOINT gets `sleep infinity` instead, never the CMD
# (daytonaio/daytona@b5a5d9e7 apps/api/src/sandbox/services/snapshot.service.ts:883-901). That CMD starts agentrun-dial
# when AGENTRUN_ATTACH_URL is in the sandbox's env, and sleeps otherwise. The provider no longer needs it: on connect
# "dial" its create leaves AGENTRUN_ATTACH_URL out of the env and starts agentrun-dial in a toolbox session itself, so a
# box snapshot registered without this entrypoint dials too, and this one sleeps instead of dialing twice. The name is
# agentrun-box-<hash>, the recipe's hash alone (this file is not in it).
#
# With --documents, the box image with the documents layer run on top (../documents/documents.sh, the libraries that
# write decks, documents and sheets, which the Docker box's documents image runs too), as its own snapshot:
# agentrun-documents-<hash>, the hash covering the box recipe and documents.sh, so agentrun-box-<hash> stays what it
# was. AGENTRUN_DAYTONA_SNAPSHOT names it for a server whose agents need those libraries (computer.needs).
#
# --documents takes no --gpu: the GPU snapshot is the box image's alone.
#
# The box snapshot itself (no --gpu, no --documents) is made from the image the release published,
# ghcr.io/parcha-ai/agentrun-box:<the recipe's hash>, by its linux/amd64 digest, not from this folder's Dockerfile: a
# deploy that registers agentrun-box-<hash> from the published image reuses a snapshot of that name only when the
# snapshot holds that image, and one built here from the Dockerfile has none, so it would hold the name and stop the
# deploy. When the recipe's image is not published (a changed recipe no release has shipped), it refuses; with
# --from-dockerfile it builds from the Dockerfile as before, for a recipe no release will publish or a target that
# cannot pull from ghcr.io.
#
#   python3 packages/computer/box/build-daytona.py [--gpu H100 | --documents | --from-dockerfile]
import hashlib
import json
import os
import sys
import urllib.error
import urllib.request

from daytona import CreateSnapshotParams, Daytona, GpuType, Image, Resources

GPUS = {"H100": GpuType.H100}

PUBLISHED = "ghcr.io/parcha-ai/agentrun-box"
MANIFESTS = ", ".join([
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
])


def published_digest(tag):
    """The linux/amd64 digest of PUBLISHED:tag, or None when ghcr.io has no such tag."""
    registry, repository = PUBLISHED.split("/", 1)
    try:
        with urllib.request.urlopen(f"https://{registry}/token?scope=repository:{repository}:pull", timeout=30) as response:
            token = json.load(response)["token"]
        request = urllib.request.Request(
            f"https://{registry}/v2/{repository}/manifests/{tag}",
            headers={"Authorization": f"Bearer {token}", "Accept": MANIFESTS},
        )
        with urllib.request.urlopen(request, timeout=30) as response:
            manifest = json.load(response)
            digest = response.headers.get("Docker-Content-Digest")
    except urllib.error.HTTPError as error:
        if error.code == 404:
            return None
        sys.exit(f"build-daytona: reading {PUBLISHED}:{tag} from {registry} failed: HTTP {error.code}")
    except (OSError, ValueError, KeyError) as error:
        sys.exit(f"build-daytona: reading {PUBLISHED}:{tag} from {registry} failed: {error}")
    if "manifests" not in manifest:
        return digest
    for entry in manifest["manifests"]:
        if entry.get("platform", {}).get("os") == "linux" and entry.get("platform", {}).get("architecture") == "amd64":
            return entry["digest"]
    sys.exit(f"build-daytona: {PUBLISHED}:{tag} has no linux/amd64 image")


args = sys.argv[1:]
usage = f"usage: build-daytona.py [--gpu {'|'.join(GPUS)} | --documents | --from-dockerfile]"
from_dockerfile = "--from-dockerfile" in args
if from_dockerfile:
    args.remove("--from-dockerfile")
    if args:
        sys.exit("build-daytona.py: --from-dockerfile builds the box snapshot alone; drop --gpu and --documents")
documents = "--documents" in args
if documents:
    args.remove("--documents")
    # The documents layer is for a CPU box: no GPU snapshot of it, whose name daytonaGpuSnapshot() would not take.
    if args:
        sys.exit("build-daytona.py: --documents builds the CPU box's documents snapshot alone; drop --gpu")
gpu = None
if args:
    if len(args) != 2 or args[0] != "--gpu" or args[1] not in GPUS:
        sys.exit(usage)
    gpu = args[1]

here = os.path.dirname(os.path.abspath(__file__))
recipe = b"".join(open(os.path.join(here, name), "rb").read() for name in ("Dockerfile", "install.sh", "agentrun-archil", "op"))
# The documents layer's folder, with a trailing separator: Daytona's SDK then files documents.sh at the top of the
# build's context as documents.sh, beside the box's install.sh, never over it.
layer = os.path.join(os.path.dirname(here), "documents", "")
if documents:
    recipe += open(os.path.join(layer, "documents.sh"), "rb").read()
digest = hashlib.sha256(recipe).hexdigest()[:12]
name = f"agentrun-archil-gpu-{gpu.lower()}-{digest}" if gpu else f"agentrun-documents-{digest}" if documents else f"agentrun-box-{digest}"
image = Image.from_dockerfile(os.path.join(here, "Dockerfile"))
if not (gpu or documents or from_dockerfile):
    published = published_digest(digest)
    if published is None:
        sys.exit(
            f"build-daytona: {PUBLISHED}:{digest} is not published. {name} is the name a release registers from that"
            " image, and a deploy that finds a snapshot of that name built from the Dockerfile cannot adopt it. Build it"
            " once the release has published the image, or pass --from-dockerfile for a recipe no release will publish"
            " or a target that cannot pull from ghcr.io."
        )
    image = f"{PUBLISHED}@{published}"
if documents:
    image = image.dockerfile_commands(["COPY documents.sh /tmp/agentrun-documents/documents.sh", "RUN sh /tmp/agentrun-documents/documents.sh && rm -rf /tmp/agentrun-documents"], context_dir=layer)
cmd = [json.loads(line[4:]) for line in open(os.path.join(here, "Dockerfile")).read().splitlines() if line.startswith("CMD ")][-1]
print(f"build-daytona: snapshot {name} from {image if isinstance(image, str) else 'the Dockerfile'}", file=sys.stderr)
Daytona().snapshot.create(
    CreateSnapshotParams(
        name=name,
        image=image,
        entrypoint=cmd,
        resources=Resources(cpu=16, memory=100, disk=400, gpu=1, gpu_type=GPUS[gpu]) if gpu else Resources(cpu=2, memory=4, disk=10),
        **({"region_id": "earth"} if gpu else {}),
    ),
    on_logs=lambda line: print(line, file=sys.stderr),
)
print(f"snapshot={name}")
