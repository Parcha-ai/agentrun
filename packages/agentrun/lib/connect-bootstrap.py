"""Prepare one private interpreter per connector build before starting the observer."""
import fcntl
import hashlib
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import venv


def private_directory(path):
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError("The AgentRun connector cache needs a private, user-owned directory.")


def bundled_files(source):
    return sorted(path for path in source.iterdir()
                  if path.is_file() and (path.suffix == ".py" or path.name == "secret_shapes.json"))


def main():
    cache, source, requirements = map(Path, sys.argv[1:4])
    if not (source / "__main__.py").is_file() or not (source / "secret_shapes.json").is_file():
        raise ValueError("AgentRun's bundled connector is missing. Reinstall the AgentRun CLI.")
    files = bundled_files(source)
    digest = hashlib.sha256(requirements.read_bytes())
    # A venv records its base interpreter's location. Rebuild when it moves or is upgraded.
    digest.update(os.fsencode(os.path.realpath(sys.executable)) + b"\0" + sys.version.encode())
    for file in files:
        digest.update(file.name.encode() + b"\0" + hashlib.sha256(file.read_bytes()).digest())
    private_directory(cache)
    directory = cache / digest.hexdigest()
    private_directory(directory)
    interpreter = directory / "bin" / "python"
    # A ready environment remains usable offline by older daemons and concurrent callers.
    with (directory / "install.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        ready = directory / "ready"
        if not ready.exists():
            print("Preparing the AgentRun connector for first use…", file=sys.stderr, flush=True)
            venv.EnvBuilder(with_pip=True).create(directory)
            clean = {k: os.environ[k] for k in ("HOME", "PATH", "LANG", "SSL_CERT_FILE", "HTTPS_PROXY", "NO_PROXY", "https_proxy", "no_proxy") if os.environ.get(k)}
            subprocess.run([interpreter, "-I", "-m", "pip", "--isolated", "--disable-pip-version-check",
                            "install", "--quiet", "--no-input", "--require-hashes", "--only-binary=:all:",
                            "-r", requirements], env=clean, check=True)
            site = subprocess.check_output([interpreter, "-I", "-c",
                                           "import sysconfig; print(sysconfig.get_path('purelib'))"], text=True).strip()
            target = Path(site) / "agentrun_connector"
            target.mkdir(exist_ok=True)
            for file in files:
                shutil.copyfile(file, target / file.name)
            subprocess.run([interpreter, "-I", "-c", "import agentrun_connector.cli"], check=True)
            ready.touch(mode=0o600)
    os.execv(interpreter, [str(interpreter), "-I", "-m", "agentrun_connector", *sys.argv[4:]])


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.CalledProcessError) as exc:
        sys.exit(f"agentrun connect: {exc}")
