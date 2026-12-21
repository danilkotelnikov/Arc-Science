#!/usr/bin/env python3
"""Build and smoke-test the native Arc Crawler engine with PyInstaller."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

PLUGIN = Path(__file__).resolve().parents[1]
ENGINE = PLUGIN / "py" / "crawler_engine.py"
OUT_DIR = PLUGIN / "bin"
WORK_DIR = PLUGIN / "_build"
NAME = "arc-crawler-engine"
COLLECT = (
    "scrapling", "curl_cffi", "patchright", "trafilatura", "ddgs", "bs4", "lxml",
    "markdownify", "pymupdf", "apify_fingerprint_datapoints",
)
# The engine uses none of these; they arrive only through optional extras and would
# multiply the binary several times. Exclude them so the one-file executable stays lean.
EXCLUDE = (
    "pandas", "numpy", "scipy", "matplotlib", "pyarrow", "polars", "dask", "xarray",
    "boto3", "botocore", "moto", "awscli", "s3transfer",
    "pytest", "IPython", "notebook", "jupyter", "seaborn", "networkx", "sympy",
    "mcp", "fastapi", "uvicorn", "sse_starlette", "starlette",
    "tensorflow", "torch", "transformers", "onnxruntime", "sklearn",
)
# Conda runtime DLLs that compiled stdlib extensions load at runtime.
RUNTIME_DLLS = (
    "sqlite3.dll", "liblzma.dll", "libbz2.dll", "libexpat.dll",
    "libcrypto-3-x64.dll", "libssl-3-x64.dll", "ffi-8.dll", "zstd.dll", "zlib1.dll",
)


def main() -> int:
    try:
        import PyInstaller  # noqa: F401
    except ImportError as exc:
        raise SystemExit("PyInstaller is required in the build environment; install it before running this recipe") from exc

    executable = OUT_DIR / (NAME + (".exe" if os.name == "nt" else ""))
    OUT_DIR.mkdir(exist_ok=True)
    WORK_DIR.mkdir(exist_ok=True)
    command = [
        sys.executable, "-B", "-X", "utf8", "-m", "PyInstaller",
        "--noconfirm", "--clean", "--onefile", "--name", NAME,
        "--distpath", str(OUT_DIR), "--workpath", str(WORK_DIR / "work"),
        "--specpath", str(WORK_DIR),
    ]
    for package in COLLECT:
        command.extend(("--collect-all", package))
    for package in EXCLUDE:
        command.extend(("--exclude-module", package))
    conda_lib = Path(sys.prefix) / "Library" / "bin"
    for dll in RUNTIME_DLLS:
        dll_path = conda_lib / dll
        if dll_path.exists():
            command.extend(("--add-binary", f"{dll_path}:."))
    command.append(str(ENGINE))
    subprocess.run(command, cwd=PLUGIN, check=True)
    result = subprocess.run(
        [str(executable)], input='{"command":"doctor","payload":{}}',
        text=True, encoding="utf-8", errors="replace", capture_output=True,
        timeout=120, cwd=PLUGIN,
    )
    if result.returncode != 0:
        raise RuntimeError(f"native doctor exited {result.returncode}: {result.stderr[-1000:]}")
    report = json.loads(result.stdout.strip().splitlines()[-1])
    if not report.get("ok") or not report.get("packaged"):
        raise RuntimeError(f"native doctor did not confirm a packaged engine: {report}")
    missing = [name for name, present in report.get("dependencies", {}).items() if not present]
    if missing:
        raise RuntimeError(f"native engine is missing dependencies: {', '.join(missing)}")
    digest = hashlib.sha256(executable.read_bytes()).hexdigest()
    (OUT_DIR / "SHA256SUMS.txt").write_text(f"{digest}  {executable.name}\n", encoding="utf-8")
    shutil.rmtree(WORK_DIR, ignore_errors=True)
    print(json.dumps({"ok": True, "executable": str(executable), "sha256": digest, "doctor": report}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
