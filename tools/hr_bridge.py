"""Heart-rate bridge: reads Bluetooth LE watches/straps through Windows and serves them to the
dashboard (local only, http://127.0.0.1:5174).

It lists every watch that is broadcasting nearby, with its signal strength, and connects to a
watch only when the dashboard asks for it. A watch that is waiting (not connected) keeps
advertising, so its signal strength tells how close it is to the computer: hold a watch next to
the computer and the dashboard knows which one it is.

Run:   python tools/hr_bridge.py                   (devices named H1*, or any that advertise heart rate)
       python tools/hr_bridge.py "Polar"           (another name prefix)
       python tools/hr_bridge.py "H1,Polar,Coros"  (several prefixes, separated by commas)
Needs: pip install --user bleak

Endpoints:
  /devices                 every watch in range: id, name, rssi, connected, state, bpm, age
  /connect?id=<id>         connect to that watch and start reading its heart rate
  /disconnect?id=<id>      let go of it (it goes back to waiting and advertising)
  /hr                      the first connected watch, in the old single-watch shape
"""
import asyncio
import json
import sys
import time
from urllib.parse import parse_qs, urlsplit

from bleak import BleakClient, BleakScanner

ARG = sys.argv[1] if len(sys.argv) > 1 else "H1"
PREFIXES = [p.strip().lower() for p in ARG.split(",") if p.strip()] or ["h1"]
HR_CHAR = "00002a37-0000-1000-8000-00805f9b34fb"
HR_SERVICE = "0000180d-0000-1000-8000-00805f9b34fb"
PORT = 5174
FORGET_AFTER = 20      # seconds without an advertisement before a waiting watch leaves the list

seen = {}    # address -> {"id", "name", "rssi", "seen", "dev", "state", "bpm", "t"}
tasks = {}   # address -> the task that keeps one watch connected


def wanted(name, adv):
    name = (name or "").lower()
    if any(name.startswith(p) for p in PREFIXES):
        return True
    return HR_SERVICE in [str(u).lower() for u in (adv.service_uuids or [])]


def on_detect(dev, adv):
    name = dev.name or adv.local_name or ""
    if not wanted(name, adv):
        return
    rec = seen.get(dev.address)
    if rec is None:
        rec = seen[dev.address] = {"id": dev.address, "name": name, "rssi": None, "seen": 0.0,
                                   "dev": dev, "state": "idle", "bpm": 0, "t": 0.0}
        print("found: %s (%s)" % (name or "?", dev.address), flush=True)
    rec["dev"] = dev
    if name:
        rec["name"] = name
    rec["seen"] = time.time()
    # Only a waiting watch advertises, so only then does the signal strength mean "how close".
    if rec["state"] == "idle" and adv.rssi is not None:
        rec["rssi"] = adv.rssi if rec["rssi"] is None else round(0.4 * rec["rssi"] + 0.6 * adv.rssi)


def on_hr(rec, data):
    flags = data[0]
    bpm = int.from_bytes(data[1:3], "little") if flags & 1 else data[1]
    if bpm > 0:
        rec["bpm"] = bpm
        rec["t"] = time.time()


async def keep_connected(addr):
    """One watch: connect, listen, and come back after a drop (the watch may sleep or go out of range)."""
    rec = seen[addr]
    try:
        while True:
            rec["state"] = "connecting"
            try:
                gone = asyncio.Event()
                async with BleakClient(rec["dev"], timeout=20, disconnected_callback=lambda c: gone.set()) as client:
                    rec["state"] = "connected"
                    rec["rssi"] = None
                    print("connected: %s (%s)" % (rec["name"] or addr, addr), flush=True)
                    await client.start_notify(HR_CHAR, lambda _, data: on_hr(rec, data))
                    await gone.wait()
            except asyncio.CancelledError:
                raise
            except Exception as e:
                print("ble error (%s): %s" % (rec["name"] or addr, e), flush=True)
            rec["state"] = "connecting"
            await asyncio.sleep(2)
    finally:
        rec.update(state="idle", bpm=0, t=0.0, rssi=None, seen=time.time())
        print("released: %s" % (rec["name"] or addr), flush=True)


def connect_device(addr):
    if addr in seen and addr not in tasks:
        tasks[addr] = asyncio.create_task(keep_connected(addr))
    return addr in seen


async def disconnect_device(addr):
    task = tasks.pop(addr, None)
    if task:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
    return True


async def scan_forever():
    """Keeps looking, so a watch switched on later shows up without restarting the bridge."""
    print("looking for watches named " + ", ".join(p.upper() for p in PREFIXES) + " or broadcasting heart rate...", flush=True)
    while True:
        try:
            async with BleakScanner(detection_callback=on_detect):
                while True:
                    await asyncio.sleep(1)
                    now = time.time()
                    for addr in [a for a, r in seen.items() if r["state"] == "idle" and now - r["seen"] > FORGET_AFTER]:
                        del seen[addr]
        except Exception as e:
            print("scan error:", e, flush=True)
            await asyncio.sleep(3)


def public(rec):
    now = time.time()
    return {
        "id": rec["id"], "name": rec["name"], "rssi": rec["rssi"], "state": rec["state"],
        "connected": rec["state"] == "connected", "bpm": rec["bpm"],
        "age": round(now - rec["t"], 1) if rec["t"] else None,
    }


def render(path):
    """The JSON for a request path."""
    if path.rstrip("/") == "/devices":
        return {"devices": [public(r) for r in seen.values()]}
    first = next((r for r in seen.values() if r["state"] == "connected"), None)
    if first is None:
        return {"bpm": 0, "t": 0.0, "connected": False, "name": "", "age": None}
    return {"bpm": first["bpm"], "t": first["t"], "connected": True, "name": first["name"], **public(first)}


async def handle(reader, writer):
    try:
        head = await reader.readuntil(b"\r\n\r\n")
        method, target = head.split(b" ", 2)[:2]
        url = urlsplit(target.decode("ascii", "replace"))
    except Exception:
        writer.close()
        return
    path, query = url.path, parse_qs(url.query)
    status = b"200 OK"
    if method == b"OPTIONS":
        status, body = b"204 No Content", b""
    elif path in ("/connect", "/disconnect"):
        addr = (query.get("id") or [""])[0]
        ok = connect_device(addr) if path == "/connect" else await disconnect_device(addr)
        body = json.dumps({"ok": bool(ok)}).encode()
    else:
        body = json.dumps(render(path)).encode()
    writer.write(b"HTTP/1.1 " + status + b"\r\nContent-Type: application/json\r\nAccess-Control-Allow-Origin: *\r\n"
                 b"Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n"
                 b"Access-Control-Allow-Private-Network: true\r\n"   # lets the published board reach the bridge
                 b"Cache-Control: no-store\r\nContent-Length: " + str(len(body)).encode() + b"\r\nConnection: close\r\n\r\n" + body)
    try:
        await writer.drain()
    finally:
        writer.close()


async def main():
    server = await asyncio.start_server(handle, "127.0.0.1", PORT)
    print("bridge ready: http://127.0.0.1:%d/devices" % PORT, flush=True)
    async with server:
        await asyncio.gather(scan_forever(), server.serve_forever())


if __name__ == "__main__":
    asyncio.run(main())
