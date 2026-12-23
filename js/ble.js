/* Bluetooth heart-rate source (Web Bluetooth, standard GATT "Heart Rate" service 0x180D).
   Works with any watch / strap that broadcasts heart rate (Polar, Garmin "broadcast HR",
   Amazfit/Xiaomi "HR sharing", most chest straps...).
   Needs Chrome or Edge, and a secure origin (https or http://localhost).
   One BleSource per watch: the board holds several at once, one for each participant. */
(function (HR) {
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  HR.BleSource = class BleSource {
    /** @param {(bpm:number, dt:number)=>void} onBpm  @param {(state:string, info?:any)=>void} onState */
    constructor(onBpm, onState) {
      this.onBpm = onBpm;
      this.onState = onState || (() => {});
      this.device = null;
      this.char = null;
      this.last = 0;
      this.manual = false;       // true once we asked for the disconnect ourselves
      this._handler = e => this._onValue(e);
      this._gone = () => { if (!this.manual) this._lost(); };
    }

    static get supported() { return !!(navigator.bluetooth && window.isSecureContext); }

    /** Chrome can hand back devices that were chosen from the list before (no list needed). */
    static get canReconnect() { return !!(navigator.bluetooth && window.isSecureContext && typeof navigator.bluetooth.getDevices === 'function'); }

    /** A device chosen earlier, by its id; null when the browser does not keep it. */
    static async knownDevice(id) {
      if (!BleSource.canReconnect) return null;
      try { return (await navigator.bluetooth.getDevices()).find(d => d.id === id) || null; }
      catch (e) { return null; }
    }

    get connected() { return !!(this.device && this.device.gatt && this.device.gatt.connected); }
    get id() { return this.device ? this.device.id : null; }
    /** Short tag from the device id, to tell apart devices that have no name or share one (two iPhones). */
    static shortId(id) { return String(id || '').replace(/[^A-Za-z0-9]/g, '').slice(-4).toLowerCase(); }
    /** The device's own name, else the name it reports over Bluetooth, else "device <tag>". */
    get name() {
      if (!this.device) return 'שעון';
      return this.device.name || this.gattName || ('מכשיר ' + BleSource.shortId(this.device.id));
    }

    /** @param {{all?:boolean, nameFilter?:string, exclude?:string[], isTaken?:(id:string)=>boolean}} opt
     *  all=true lists every nearby Bluetooth device, for watches that broadcast heart rate without
     *  advertising the service. nameFilter lists only devices with exactly that name (the watch used
     *  last time), so the list holds one entry. exclude = names to leave out of the list (devices that
     *  are connected already; Chrome 114+, older versions ignore it). isTaken tells which devices are
     *  already on the board: picking one of those again is refused before anything is connected, because
     *  connecting and disconnecting the same device twice would cut the link of the trainee who has it. */
    async connect(opt = {}) {
      if (!BleSource.supported) throw new Error('unsupported');
      this.onState('choosing');
      const optionalServices = ['heart_rate', 'battery_service', 'device_information', 'generic_access'];
      const request = opt.nameFilter ? { filters: [{ name: opt.nameFilter }], optionalServices }
        : opt.all ? { acceptAllDevices: true, optionalServices }
                  : { filters: [{ services: ['heart_rate'] }], optionalServices };
      // Chrome allows an exclusion list only next to filters.
      if (request.filters && opt.exclude && opt.exclude.length) request.exclusionFilters = opt.exclude.map(name => ({ name }));
      const device = await navigator.bluetooth.requestDevice(request);
      if (opt.isTaken && opt.isTaken(device.id)) {
        throw Object.assign(new Error('already-connected'), { deviceName: device.name || ('מכשיר ' + BleSource.shortId(device.id)), deviceId: device.id });
      }
      this.device = device;
      this.manual = false;
      device.addEventListener('gattserverdisconnected', this._gone);
      this.onState('connecting', { name: this.name });
      try {
        await this._open();
      } catch (e) {
        this.manual = true;
        try { device.gatt.disconnect(); } catch (x) { /* never connected */ }
        const name = device.name;
        this._cleanup();
        if (e && e.message === 'no-hr-service') e.deviceName = name;
        throw e;
      }
      this.onState('connected', { name: this.name });
    }

    /** Connect to a device the browser already knows, without the list. It must be switched on and near.
     *  The board does not use the browser's experimental "listen for advertisements" calls: they are silent
     *  on Windows and are a suspect when the page crashes. The connection is simply tried, with a time limit. */
    async connectTo(device, waitMs = 8000, isTaken) {
      if (!BleSource.supported) throw new Error('unsupported');
      if (isTaken && isTaken(device.id)) {
        throw Object.assign(new Error('already-connected'), { deviceName: device.name || ('מכשיר ' + BleSource.shortId(device.id)), deviceId: device.id });
      }
      this.onState('connecting', { name: device.name || ('מכשיר ' + BleSource.shortId(device.id)) });
      this.device = device;
      this.manual = false;
      device.addEventListener('gattserverdisconnected', this._gone);
      try {
        await this._openWithin(waitMs);
      } catch (e) {
        this.manual = true;
        try { device.gatt.disconnect(); } catch (x) { /* never connected */ }
        const name = device.name;
        this._cleanup();
        if (e && e.message === 'no-hr-service') { e.deviceName = name; throw e; }
        throw Object.assign(new Error('not-in-range'), { name: 'NotInRange', cause: e });
      }
      this.onState('connected', { name: this.name });
    }

    /** _open with a time limit: a connection to a device that is not there can otherwise hang for minutes. */
    _openWithin(ms) {
      let timer = null;
      const tooLong = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); });
      return Promise.race([this._open(), tooLong]).finally(() => clearTimeout(timer));
    }

    async _open() {
      const server = await this.device.gatt.connect();
      let service;
      try { service = await server.getPrimaryService('heart_rate'); }
      catch (e) {
        // Only "not found" means the device has no heart rate. Right after a watch comes back into range, Windows
        // often fails the service lookup with another error (NetworkError, "GATT operation failed"): that is a
        // passing failure, and is passed on as it is so the reconnect keeps trying.
        if (e && e.name === 'NotFoundError') throw new Error('no-hr-service');
        throw e;
      }
      if (this.char) { try { this.char.removeEventListener('characteristicvaluechanged', this._handler); } catch (e) { /* stale */ } }
      this.char = await service.getCharacteristic('heart_rate_measurement');
      this.char.addEventListener('characteristicvaluechanged', this._handler);
      await this.char.startNotifications();
      this.hadHr = true;                                       // it did broadcast heart rate: never "a different device" later
      this.last = performance.now();
      this._watch();
      if (!this.device.name && !this.gattName) await this._readName(server);
    }

    /** A link that still says "connected" but delivers nothing for a long while (a watch that fell asleep without
        saying goodbye) is cut and reconnected, instead of waiting for the radio to notice by itself. */
    _watch() {
      if (this._wd) return;
      this._wd = setInterval(() => {
        if (this.manual || this.idle || !this.device || this._retrying || !this.connected) return;
        if (performance.now() - this.last > 25000) {
          HR.log(this.name + ': אין נתונים כבר 25 שניות, מחבר מחדש');
          try { this.device.gatt.disconnect(); } catch (e) { /* already gone */ }
        }
      }, 5000);
    }

    /** Phones that broadcast heart rate often hide their name in the advertisement but still
        answer the standard "Device Name" question once connected. Never blocks for long. */
    async _readName(server) {
      try {
        const read = (async () => {
          const ga = await server.getPrimaryService('generic_access');
          const ch = await ga.getCharacteristic('gap.device_name');
          return new TextDecoder().decode(await ch.readValue()).replace(/\0/g, '').trim();
        })();
        const name = await Promise.race([read, sleep(2500).then(() => '')]);
        if (name) this.gattName = name.slice(0, 40);
      } catch (e) { /* no name to read: the short tag stands in */ }
    }

    /** The link dropped by itself (out of range, watch asleep, a hiccup in the radio): keep trying to get it
     *  back for as long as the watch is on the board. It only stops when the watch is disconnected on purpose,
     *  so a watch that was away for a minute comes back by itself. The pauses grow (up to 6 s: a longer pause
     *  is time lost when the watch comes back), and each try has a time limit and is cancelled when it passes,
     *  so tries never pile up on the computer's Bluetooth. */
    async _lost() {
      if (this._retrying) return;
      this._retrying = true;
      this.onState('reconnecting', { name: this.name });
      let pause = 1000, tries = 0;
      while (!this.manual && this.device) {
        await sleep(pause);
        if (this.manual || !this.device) break;
        // After a long absence the browser's old handle of the device can go stale and fail every time, even with the
        // watch back in the room. Every few tries a fresh handle is taken from the browser (where it keeps devices).
        if (++tries % 4 === 0) await this._freshHandle();
        if (this.manual || !this.device) break;
        try {
          await this._openWithin(10000);
          this._retrying = false;
          this.onState('connected', { name: this.name, again: true });
          return;
        } catch (e) {
          if (!this.device) break;
          if (e && e.message === 'no-hr-service' && !this.hadHr) {   // it is a different device now: nothing to wait for
            this._retrying = false;
            const name = this.name;
            this._cleanup();
            this.onState('disconnected', { name });
            return;
          }
          try { this.device.gatt.disconnect(); } catch (x) { /* nothing to cancel */ }
        }
        pause = Math.min(6000, Math.round(pause * 1.5));
      }
      this._retrying = false;
    }

    /** Swap in the browser's current handle for the same device id, keeping the drop listener on it. */
    async _freshHandle() {
      const old = this.device;
      if (!old) return;
      const fresh = await BleSource.knownDevice(old.id);
      if (!fresh || fresh === old || this.device !== old) return;
      try { old.gatt.disconnect(); } catch (e) { /* nothing to cancel */ }
      old.removeEventListener('gattserverdisconnected', this._gone);
      fresh.addEventListener('gattserverdisconnected', this._gone);
      this.device = fresh;
    }

    disconnect() {
      this.manual = true;
      const name = this.name;
      try { if (this.device && this.device.gatt.connected) this.device.gatt.disconnect(); } catch (e) { /* already gone */ }
      this._cleanup();
      this.onState('disconnected', { name, manual: true });
    }

    _cleanup() {
      clearInterval(this._wd); this._wd = null;
      if (this.char) { try { this.char.removeEventListener('characteristicvaluechanged', this._handler); } catch (e) { /* ignore */ } }
      if (this.device) this.device.removeEventListener('gattserverdisconnected', this._gone);
      this.char = null; this.device = null;
    }

    /** Heart Rate Measurement: flags byte, then 8-bit or 16-bit bpm (flag bit 0). */
    _onValue(e) {
      const dv = e.target.value;
      if (!dv || dv.byteLength < 2) return;                    // a broken packet from the device
      const flags = dv.getUint8(0);
      if ((flags & 1) && dv.byteLength < 3) return;
      const bpm = (flags & 1) ? dv.getUint16(1, true) : dv.getUint8(1);
      const now = performance.now();
      const dt = Math.min(2, Math.max(0.2, (now - this.last) / 1000));
      this.last = now;
      if (bpm > 0) this.onBpm(bpm, dt);
    }
  };
})(window.HR);
