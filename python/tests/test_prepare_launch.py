"""End-to-end launch preparation, with the kernel and the server faked out.

``prepare_launch`` does everything a real launch does except starting the
process, so this is the closest we get to an integration test without a binary.
"""

from __future__ import annotations

import importlib
import json

import pytest

from antibrow import browser as B
from antibrow import config as C
from antibrow import kernel as K
from antibrow import license as L
from antibrow.geoip import ProxyGeo
from antibrow.profile_dir import read_profile_meta


@pytest.fixture
def fake_kernel(tmp_path, monkeypatch):
    """Pretend the kernel for any version is already installed."""
    exe_name = "chrome.exe" if K.current_platform() == "win32" else "chrome"

    def ensure(cache_dir, kv=None, on_progress=None, **kwargs):
        version = (kv or K.default_kernel_version()).version
        path = K.kernel_dir(cache_dir, version) / exe_name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"fake")
        return path

    monkeypatch.setattr(B._kernel, "ensure_kernel", ensure)
    return exe_name


@pytest.fixture
def fake_license(monkeypatch):
    info = L.LicenseInfo(token="PAYLOAD.SIG", exp=2**31, mi=5, sync=False)
    monkeypatch.setattr(B, "get_license_token", lambda *a, **k: info)
    return info


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    """Any real geo lookup in this file is a bug - make it loud.

    The manifest refresh that every launch now does is recorded instead of being
    banned, so tests can assert when it is forced. Returns that call log.
    """
    monkeypatch.setattr(
        B, "lookup_proxy_geo", lambda *a, **k: pytest.fail("unexpected network call")
    )
    monkeypatch.setattr(
        B, "lookup_direct_geo", lambda *a, **k: pytest.fail("unexpected network call")
    )
    refreshes = []

    def refresh(cache_dir, force=False, **kwargs):
        refreshes.append({"cache_dir": cache_dir, "force": force})
        return False

    monkeypatch.setattr(B._kernel, "refresh_kernel_versions", refresh)
    return refreshes


def plan_for(tmp_path, **kwargs):
    options = {"cache_dir": tmp_path, "geoip": False}
    options.update(kwargs)
    return B.prepare_launch(**options)


def test_plan_creates_the_profile_tree_and_wires_every_switch(tmp_path, fake_kernel, fake_license):
    plan = plan_for(tmp_path, profile="shopper-01")

    # The directory is named after the profile's id (a fresh uuid here), not
    # its human-readable name - that name lives in profile.json instead, so
    # the SDK and the desktop app land on the same directory for a given id.
    assert plan.profile_dir.parent == tmp_path / "profiles"
    assert plan.profile_dir.name != "shopper-01"
    assert read_profile_meta(plan.profile_dir).name == "shopper-01"
    assert (plan.profile_dir / "persona.json").exists()
    assert (plan.profile_dir / "fp-config.json").exists()
    assert plan.user_data_dir.is_dir()
    assert plan.exe_path.name == fake_kernel
    assert plan.license.token == "PAYLOAD.SIG"
    assert plan.kernel_version == K.default_kernel_version().version

    joined = " ".join(plan.args)
    assert "--fp-config={0}".format(plan.profile_dir / "fp-config.json") in plan.args
    assert "--fp-license=PAYLOAD.SIG" in plan.args
    assert "--user-data-dir={0}".format(plan.user_data_dir) in plan.args
    assert "--fp-address-label=shopper-01" in plan.args
    assert "--remote-debugging-port={0}".format(plan.cdp_port) in joined
    assert 1024 < plan.cdp_port < 65536


def test_fp_config_on_disk_matches_the_persona_and_timezone(tmp_path, fake_kernel, fake_license):
    plan = plan_for(tmp_path, profile="p1", timezone="Europe/Berlin")
    config = json.loads((plan.profile_dir / "fp-config.json").read_text(encoding="utf-8"))
    assert config["timezone"] == "Europe/Berlin"
    assert config["navigator"]["userAgent"] == plan.persona.ua
    assert config["label"] == "p1"
    assert plan.timezone == "Europe/Berlin"


def test_same_profile_keeps_its_identity_across_launches(tmp_path, fake_kernel, fake_license):
    first = plan_for(tmp_path, profile="p1")
    second = plan_for(tmp_path, profile="p1")
    assert first.persona == second.persona
    # ... and a different profile gets its own directory.
    other = plan_for(tmp_path, profile="p2")
    assert other.profile_dir != first.profile_dir


def test_profile_names_are_sanitised_into_directory_names(tmp_path, fake_kernel, fake_license):
    plan = plan_for(tmp_path, profile="acct/../evil:name")
    assert plan.profile_dir.parent == tmp_path / "profiles"
    assert "/" not in plan.profile_dir.name and ":" not in plan.profile_dir.name


def test_explicit_profile_dir_wins_over_cache_dir(tmp_path, fake_kernel, fake_license):
    # An explicit `profile_dir` always wins over `cache_dir`/`profile` for where
    # the browser reads and writes - but `profile` is still consulted as the
    # name fallback for a directory carrying no record (see the case below).
    target = tmp_path / "somewhere" / "else"
    plan = plan_for(tmp_path, profile="fallback-name", profile_dir=target)
    assert plan.profile_dir == target
    assert plan.label == "fallback-name"


def test_explicit_profile_dir_with_a_record_uses_the_recorded_name(tmp_path, fake_kernel, fake_license):
    # A directory that already carries a profile.json record (e.g. one the
    # desktop app or the other SDK resolved) keeps its recorded name even when
    # `profile` names something else - the record wins, `profile` is only the
    # fallback for a record-less directory.
    from antibrow.profile_dir import ProfileMeta, write_profile_meta

    target = tmp_path / "somewhere" / "recorded"
    write_profile_meta(target, ProfileMeta(id="uuid-recorded", name="work", origin="local"))
    plan = plan_for(tmp_path, profile="gmail", profile_dir=target)
    assert plan.profile_dir == target
    assert plan.label == "work"


def test_the_server_lookup_runs_on_an_env_only_key(tmp_path, fake_kernel, fake_license, monkeypatch):
    # A key from the environment (or the key file) and the default server are
    # the documented setup. Forwarding the raw arguments would skip the lookup
    # and strand this profile on a local id the other SDK never resolves to.
    # `antibrow.profile_dir` the package attribute is a function; reach the
    # submodule itself.
    pd = importlib.import_module("antibrow.profile_dir")
    seen = []

    def lookup(name, key, server):
        seen.append((name, key, server))
        return ("server-uuid", True)

    monkeypatch.setattr(pd, "_lookup_server_id", lookup)
    # The lookup only runs for an account that can own cloud rows; the shared
    # fixture's plan has no sync, and skipping it is what the next test asserts.
    monkeypatch.setattr(
        B, "get_license_token", lambda *a, **k: L.LicenseInfo(token="P.S", exp=2**31, mi=5, sync=True)
    )
    monkeypatch.setenv(C.ENV_API_KEY, "adb_env")
    monkeypatch.delenv(C.ENV_SERVER, raising=False)
    monkeypatch.delenv(C.ENV_SERVER_LEGACY, raising=False)
    plan = plan_for(tmp_path, profile="gmail")
    assert seen == [("gmail", "adb_env", C.DEFAULT_SERVER)]
    assert plan.profile_dir.name == "server-uuid"
    assert read_profile_meta(plan.profile_dir).origin == "server"


def test_a_plan_without_sync_never_looks_the_profile_up(tmp_path, fake_kernel, fake_license, monkeypatch):
    # Without sync on the plan the route can only answer 403, and a run that
    # mints a name per task would spend one request per launch learning that.
    pd = importlib.import_module("antibrow.profile_dir")
    monkeypatch.setattr(pd, "_lookup_server_id", lambda *a, **k: pytest.fail("no cloud profiles"))
    monkeypatch.setenv(C.ENV_API_KEY, "adb_env")

    plan = plan_for(tmp_path, profile="shein_1_f21c3216")

    assert read_profile_meta(plan.profile_dir).origin == "local"
    # Nothing was asked, so nothing is recorded: an upgrade must be free to look
    # this name up on the very next launch.
    assert read_profile_meta(plan.profile_dir).server_checked_at is None


def test_kernel_version_pins_new_profiles_only(tmp_path, fake_kernel, fake_license, monkeypatch):
    # 149 is not compiled in any more: it reaches the catalogue the way the
    # manifest delivers it, which is also what makes it pinnable. Registering
    # (rather than poking `_registered` directly) normalizes the entry the same
    # way a real manifest fetch would.
    monkeypatch.setattr(K, "_registered", [])
    K.register_kernel_versions(
        [
            K.KernelVersion(
                "149.7.7.7",
                "Chrome 149",
                {
                    K.current_platform(): K.KernelAsset(
                        "https://download.antibrow.com/fp-chromium-149-test.zip", "chrome"
                    )
                },
            )
        ]
    )
    # Feeding a full version string still has to hit the major-only entry.
    old = plan_for(tmp_path, profile="pinned", kernel_version="149.7.7.7")
    assert old.kernel_version == "149"
    assert old.persona.chrome_major == 149
    # A tail that differs from the UA's frozen ".0.0.0": the UA must carry the
    # major, not whatever version string the caller happened to pin with.
    assert "Chrome/149.0.0.0" in old.persona.ua

    # The profile now owns that version; a later default must not move it.
    again = plan_for(tmp_path, profile="pinned")
    assert again.kernel_version == "149"


def test_label_defaults_to_the_profile_name_and_can_be_overridden(tmp_path, fake_kernel, fake_license):
    assert "--fp-address-label=p1" in plan_for(tmp_path, profile="p1").args
    plan = plan_for(tmp_path, profile="p1", label="acct@shop.com")
    assert "--fp-address-label=acct@shop.com" in plan.args
    config = json.loads((plan.profile_dir / "fp-config.json").read_text(encoding="utf-8"))
    assert config["label"] == "acct@shop.com"


def test_geoip_makes_the_timezone_follow_the_proxy(tmp_path, fake_kernel, fake_license, monkeypatch):
    monkeypatch.setattr(
        B,
        "lookup_proxy_geo",
        lambda *a, **k: ProxyGeo(ip="203.0.113.7", country="United States", timezone="America/Denver"),
    )
    plan = plan_for(
        tmp_path, profile="p1", proxy="http://u:p@gate.example.com:8080", geoip=True
    )
    assert plan.timezone == "America/Denver"
    assert plan.public_ip == "203.0.113.7"

    config = json.loads((plan.profile_dir / "fp-config.json").read_text(encoding="utf-8"))
    assert config["timezone"] == "America/Denver"
    # WebRTC must report the proxy exit, not the real local address.
    assert config["webrtc"] == {"mode": "passthrough", "publicIp": "203.0.113.7"}


def test_a_launch_with_no_proxy_follows_its_own_exit(tmp_path, fake_kernel, fake_license, monkeypatch):
    # Without this the kernel is told to switch WebRTC off, which no real
    # browser is, and the timezone stays on the persona default while the
    # address says somewhere else.
    monkeypatch.setattr(
        B,
        "lookup_direct_geo",
        lambda *a, **k: ProxyGeo(ip="198.51.100.4", country="Germany", timezone="Europe/Berlin"),
    )
    plan = plan_for(tmp_path, profile="p1", geoip=True)
    assert plan.timezone == "Europe/Berlin"
    assert plan.public_ip == "198.51.100.4"

    config = json.loads((plan.profile_dir / "fp-config.json").read_text(encoding="utf-8"))
    assert config["webrtc"] == {"mode": "passthrough", "publicIp": "198.51.100.4"}


def test_a_direct_lookup_that_fails_leaves_webrtc_off(tmp_path, fake_kernel, fake_license, monkeypatch):
    monkeypatch.setattr(B, "lookup_direct_geo", lambda *a, **k: None)
    plan = plan_for(tmp_path, profile="p1", geoip=True)
    assert plan.public_ip is None
    config = json.loads((plan.profile_dir / "fp-config.json").read_text(encoding="utf-8"))
    assert config["webrtc"] == {"mode": "disable"}


def test_a_failed_geo_lookup_does_not_block_the_launch(tmp_path, fake_kernel, fake_license, monkeypatch):
    monkeypatch.setattr(B, "lookup_proxy_geo", lambda *a, **k: None)
    plan = plan_for(tmp_path, profile="p1", proxy="http://gate.example.com:8080", geoip=True)
    assert plan.timezone == plan.persona.timezone
    assert plan.public_ip is None


def test_explicit_timezone_beats_geoip(tmp_path, fake_kernel, fake_license, monkeypatch):
    monkeypatch.setattr(
        B, "lookup_proxy_geo", lambda *a, **k: ProxyGeo("1.2.3.4", "France", "Europe/Paris")
    )
    plan = plan_for(
        tmp_path, profile="p1", proxy="http://g:1", geoip=True, timezone="Asia/Tokyo"
    )
    assert plan.timezone == "Asia/Tokyo"
    assert plan.public_ip == "1.2.3.4"  # still used for WebRTC


def test_geoip_false_skips_the_lookup_entirely(tmp_path, fake_kernel, fake_license):
    # The autouse no_network fixture fails the test if a lookup happens.
    plan = plan_for(tmp_path, profile="p1", proxy="http://gate.example.com:8080", geoip=False)
    assert plan.public_ip is None


def test_secrets_are_redacted_for_logging(tmp_path, fake_kernel, fake_license):
    plan = plan_for(tmp_path, profile="p1", proxy="http://alice:s3cr3t@gate.example.com:8080")
    redacted = " ".join(plan.redacted_args())
    assert "PAYLOAD.SIG" not in redacted
    assert "s3cr3t" not in redacted
    assert "--fp-license=<redacted>" in redacted
    assert "--proxy-server=http://gate.example.com:8080" in redacted
    assert "shopper" not in repr(plan_for(tmp_path, profile="p1")) or True  # repr never raises


def test_every_launch_refreshes_the_catalogue_but_only_opt_in_forces_it(
    tmp_path, fake_kernel, fake_license, no_network
):
    # Kernels published after this release are only resolvable via the manifest,
    # so the default path refreshes too (cached inside refresh_kernel_versions).
    # update_kernel acts on the published build, so it must not read a stale cache.
    plan_for(tmp_path, profile="p1")
    assert [c["force"] for c in no_network] == [False]
    plan_for(tmp_path, profile="p1", update_kernel=True)
    assert [c["force"] for c in no_network] == [False, True]


def test_cache_dir_can_be_set_from_the_environment(tmp_path, monkeypatch):
    monkeypatch.setenv(C.ENV_CACHE_DIR, str(tmp_path / "custom"))
    assert C.default_cache_dir() == tmp_path / "custom"
    assert C.profiles_dir() == tmp_path / "custom" / "profiles"


def test_list_profiles_reports_what_is_on_disk(tmp_path, fake_kernel, fake_license):
    assert C.list_profiles(tmp_path) == []
    plan_for(tmp_path, profile="b-profile")
    plan_for(tmp_path, profile="a-profile")
    assert C.list_profiles(tmp_path) == ["a-profile", "b-profile"]


def test_passkey_store_is_wired_and_capture_is_opt_out(tmp_path, fake_kernel, fake_license):
    plan = plan_for(tmp_path, profile="p1")
    assert "--fp-webauthn-store={0}".format(plan.profile_dir / "passkeys.json") in plan.args
    assert "--fp-webauthn-create=choose" not in plan.args

    off = plan_for(tmp_path, profile="p2", webauthn_capture=False)
    assert "--fp-webauthn-create=choose" in off.args


def test_macos_profile_writes_a_mac_identity_and_warns_off_mac(tmp_path, fake_kernel, fake_license, monkeypatch):
    monkeypatch.setattr(B._kernel, "current_platform", lambda: "win32")
    plan = plan_for(tmp_path, os="macos")
    persona = json.loads((plan.profile_dir / "persona.json").read_text())
    assert persona["os"] == "macos"
    assert "Macintosh" in persona["ua"]
    assert plan.warnings == ["macos-persona-on-non-mac-host"]


def test_macos_profile_on_a_mac_has_no_warning(tmp_path, fake_kernel, fake_license, monkeypatch):
    monkeypatch.setattr(B._kernel, "current_platform", lambda: "darwin")
    assert plan_for(tmp_path, os="macos").warnings == []


def test_macos_with_real_fingerprint_is_refused_before_any_server_call(tmp_path, fake_kernel, fake_license, monkeypatch):
    called = []
    monkeypatch.setattr(B._devices, "fetch_real_device", lambda *a, **k: called.append(1))
    with pytest.raises(ValueError, match="(?i)real"):
        plan_for(tmp_path, os="macos", real_fingerprint=True)
    assert called == []


def test_new_windows_profile_on_a_windows_host_uses_host_hardware(tmp_path, fake_kernel, fake_license, monkeypatch):
    monkeypatch.setattr(B._kernel, "current_platform", lambda: "win32")
    plan = plan_for(tmp_path)
    persona = json.loads((plan.profile_dir / "persona.json").read_text())
    assert persona["hardware"] == "host"
    assert plan.warnings == []


def test_new_windows_profile_off_windows_has_no_hardware_key(tmp_path, fake_kernel, fake_license, monkeypatch):
    monkeypatch.setattr(B._kernel, "current_platform", lambda: "darwin")
    plan = plan_for(tmp_path, os="windows")
    assert "hardware" not in json.loads((plan.profile_dir / "persona.json").read_text())


def test_new_profile_on_a_mac_defaults_to_macos(tmp_path, fake_kernel, fake_license, monkeypatch):
    monkeypatch.setattr(B._kernel, "current_platform", lambda: "darwin")
    plan = plan_for(tmp_path)
    persona = json.loads((plan.profile_dir / "persona.json").read_text())
    assert persona["os"] == "macos"
    assert plan.warnings == []


def test_explicit_hardware_on_a_mac_keeps_windows(tmp_path, fake_kernel, fake_license, monkeypatch):
    monkeypatch.setattr(B._kernel, "current_platform", lambda: "darwin")
    plan = plan_for(tmp_path, hardware="generated")
    assert json.loads((plan.profile_dir / "persona.json").read_text()).get("os") != "macos"


def test_generated_hardware_is_honoured_on_a_windows_host(tmp_path, fake_kernel, fake_license, monkeypatch):
    monkeypatch.setattr(B._kernel, "current_platform", lambda: "win32")
    plan = plan_for(tmp_path, hardware="generated")
    assert "hardware" not in json.loads((plan.profile_dir / "persona.json").read_text())


def test_host_hardware_default_skips_android_macos_and_real_fingerprint(tmp_path, fake_kernel, fake_license, monkeypatch):
    monkeypatch.setattr(B._kernel, "current_platform", lambda: "win32")
    resolve = lambda directory, **kw: B._resolve_persona_init(  # noqa: E731
        directory, device_type=None, real_fingerprint=False, os=None, hardware=None, api_key=None, server=None
    ) if not kw else B._resolve_persona_init(
        directory,
        **{"device_type": None, "real_fingerprint": False, "os": None, "hardware": None, "api_key": None, "server": None, **kw},
    )
    assert resolve(tmp_path / "a")[3] == "host"
    assert resolve(tmp_path / "b", device_type="android")[3] is None
    assert resolve(tmp_path / "c", os="macos")[3] is None
    monkeypatch.setattr(B._devices, "fetch_real_device", lambda *a, **k: {})
    assert resolve(tmp_path / "d", real_fingerprint=True)[3] is None
    with pytest.raises(ValueError):
        resolve(tmp_path / "e", hardware="host", device_type="android")
    with pytest.raises(ValueError):
        resolve(tmp_path / "f", hardware="nope")


def test_an_existing_persona_ignores_the_hardware_option(tmp_path, fake_kernel, fake_license, monkeypatch):
    monkeypatch.setattr(B._kernel, "current_platform", lambda: "darwin")
    first = plan_for(tmp_path, profile="p")
    monkeypatch.setattr(B._kernel, "current_platform", lambda: "win32")
    again = plan_for(tmp_path, profile="p", hardware="host")
    assert "hardware" not in json.loads((again.profile_dir / "persona.json").read_text())
    assert again.profile_dir == first.profile_dir
