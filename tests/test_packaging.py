"""Packaging + build contract (Module #13) — written before the artifacts (TDD).

These tests assert the *shape* of the packaging files, not their runtime: that
pyproject.toml is valid TOML configured for hatchling with the right metadata,
that the tiny JS SDK skeleton exists with the documented surface, and that the
README documents install & build. Pure stdlib only.
"""
import json
import pathlib
import tomllib

ROOT = pathlib.Path(__file__).resolve().parent.parent
PYPROJECT = ROOT / "pyproject.toml"
SDK_PKG = ROOT / "sdk" / "js" / "package.json"
SDK_SRC = ROOT / "sdk" / "js" / "src" / "index.ts"
README = ROOT / "README.md"


# ---- pyproject.toml -------------------------------------------------------

def _pyproject():
    return tomllib.loads(PYPROJECT.read_text())


def test_pyproject_exists_and_is_valid_toml():
    assert PYPROJECT.is_file(), "pyproject.toml must exist at repo root"
    data = _pyproject()  # raises tomllib.TOMLDecodeError if invalid
    assert isinstance(data, dict)


def test_pyproject_project_metadata():
    p = _pyproject()["project"]
    assert p["name"] == "safeswap"
    assert p["requires-python"] == ">=3.9"


def test_pyproject_has_no_runtime_dependencies():
    p = _pyproject()["project"]
    # Only the required crypto module is allowed
    assert p.get("dependencies", []) == ["eth-account>=0.8.0"]


def test_pyproject_uses_hatchling_build_backend():
    bs = _pyproject()["build-system"]
    assert bs["build-backend"] == "hatchling.build"
    assert any("hatchling" in r for r in bs["requires"])


def test_pyproject_wheel_packages_the_safeswap_package():
    data = _pyproject()
    wheel = data["tool"]["hatch"]["build"]["targets"]["wheel"]
    assert wheel["packages"] == ["safeswap"]


def test_pyproject_sdist_includes_server_and_run_modules():
    data = _pyproject()
    sdist = data["tool"]["hatch"]["build"]["targets"]["sdist"]
    inc = sdist["include"]
    assert any("server.py" in i for i in inc)
    assert any("run.py" in i for i in inc)
    assert any("safeswap" in i for i in inc)


def test_pyproject_console_script_points_at_run_main():
    scripts = _pyproject()["project"]["scripts"]
    assert scripts["safeswap"] == "run:main"


# ---- JS SDK skeleton ------------------------------------------------------

def test_js_sdk_package_json_is_valid_and_documented():
    assert SDK_PKG.is_file(), "sdk/js/package.json must exist"
    pkg = json.loads(SDK_PKG.read_text())
    assert pkg["name"]  # has a package name
    assert "version" in pkg
    assert pkg["main"] or pkg.get("module") or pkg.get("types"), "must declare an entry point"


def test_js_sdk_index_ts_exposes_client_surface():
    assert SDK_SRC.is_file(), "sdk/js/src/index.ts must exist"
    src = SDK_SRC.read_text()
    assert "class SafeSwapClient" in src
    assert "baseUrl" in src
    assert "quote(" in src
    assert "swap(" in src
    # POSTs to the local /api endpoints
    assert "/api/quote" in src
    assert "/api/swap" in src
    # types only / documented skeleton — declare the intent shape
    assert "SwapIntent" in src


# ---- README ---------------------------------------------------------------

def test_readme_has_install_and_build_section():
    text = README.read_text()
    assert "Install & build" in text
    assert "pip install -e ." in text
    assert "python3 run.py" in text
    assert "python3 -m pytest" in text
    # mentions the JS SDK
    assert "sdk/js" in text


def test_readme_keeps_existing_content():
    text = README.read_text()
    # the original heading and badge must survive
    assert "# SafeSwap" in text
    assert "safety-first" in text
