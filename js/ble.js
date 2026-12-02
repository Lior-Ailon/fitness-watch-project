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
     *  Listening for it first helps some systems find it again, but not every Chrome reports what it hears
     *  (on Windows the listening may stay silent), so the connection is tried either way. */
    async connectTo(device, waitMs = 8000, isTaken) {
      if (!BleSource.supported) throw new Error('unsupported');
      if (isTaken && isTaken(device.id)) {
        throw Object.assign(new Error('already-connected'), { deviceName: device.name || ('מכשיר ' + BleSource.shortId(device.id)), deviceId: device.id });
      }
      this.onState('connecting', { name: device.name || ('מכשיר ' + BleSource.shortId(device.id)) });
      try { await this._heard(device, Math.min(waitMs, 4000)); } catch (e) { /* not heard: try to connect anyway */ }
      this.device = device;
      this.manual = false;
      device.addEventListener('gattserverdisconnected', this._gone);
      let timer = null;
      try {
        const tooLong = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), Math.max(8000, waitMs)); });
        await Promise.race([this._open(), tooLong]);
      } catch (e) {
        this.manual = true;
        try { device.gatt.disconnect(); } catch (x) { /* never connected */ }
        const name = device.name;
        this._cleanup();
        if (e && e.message === 'no-hr-service') { e.deviceName = name; throw e; }
        throw Object.assign(new Error('not-in-range'), { name: 'NotInRange', cause: e });
      } finally { clearTimeout(timer); }
      this.onState('connected', { name: this.name });
    }

    /** Resolves once the device is heard advertising; rejects with name "NotInRange" after waitMs. */
    _heard(device, waitMs) {
      if (typeof device.watchAdvertisements !== 'function') return Promise.resolve();
      return new Promise((resolve, reject) => {
        const ac = new AbortController();
        let over = false;
        const end = heard => {
          if (over) return;
          over = true;
          clearTimeout(timer); device.removeEventListener('advertisementreceived', onAd); ac.abort();
          if (heard) resolve(); else reject(Object.assign(new Error('not-in-range'), { name: 'NotInRange' }));
        };
        const onAd = () => end(true);
        const timer = setTimeout(() => end(false), waitMs);
        device.addEventListener('advertisementreceived', onAd);
        // A browser that cannot listen to this device is not a reason to give up: just try to connect.
        device.watchAdvertisements({ signal: ac.signal }).catch(() => end(true));
      });
    }

    async _open() {
      const server = await this.device.gatt.connect();
      let service;
      try { service = await server.getPrimaryService('heart_rate'); }
      catch (e) { throw new Error('no-hr-service'); }
      if (this.char) { try { this.char.removeEventListener('characteristicvaluechanged', this._handler); } catch (e) { /* stale */ } }
      this.char = await service.getCharacteristic('heart_rate_measurement');
      this.char.addEventListener('characteristicvaluechanged', this._handler);
      await this.char.startNotifications();
      this.last = performance.now();
      if (!this.device.name && !this.gattName) await this._readName(server);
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
     *  so a watch that was away for a minute comes back by itself. Between attempts it waits until the watch
     *  is heard advertising (when the browser can listen), so the radio is not hammered. */
    async _lost() {
      if (this._retrying) return;
      this._retrying = true;
      this.onState('reconnecting', { name: this.name });
      let pause = 1000;
      while (!this.manual && this.device) {
        await sleep(pause);
        if (this.manual || !this.device) break;
        try { await this._heard(this.device, 20000); } catch (e) { /* not heard yet: try anyway */ }
        if (this.manual || !this.device) break;
        try {
          await this._open();
          this._retrying = false;
          this.onState('connected', { name: this.name, again: true });
          return;
        } catch (e) {
          if (e && e.message === 'no-hr-service') {            // it is a different device now: nothing to wait for
            this._retrying = false;
            const name = this.name;
            this._cleanup();
            this.onState('disconnected', { name });
            return;
          }
        }
        pause = Math.min(8000, Math.round(pause * 1.5));
      }
      this._retrying = false;
    }

    disconnect() {
      this.manual = true;
      const name = this.name;
      try { if (this.device && this.device.gatt.connected) this.device.gatt.disconnect(); } catch (e) { /* already gone */ }
      this._cleanup();
      this.onState('disconnected', { name, manual: true });
    }

    _cleanup() {
      if (this.char) { try { this.char.removeEventListener('characteristicvaluechanged', this._handler); } catch (e) { /* ignore */ } }
      if (this.device) this.device.removeEventListener('gattserverdisconnected', this._gone);
      this.char = null; this.device = null;
    }

    /** Heart Rate Measurement: flags byte, then 8-bit or 16-bit bpm (flag bit 0). */
    _onValue(e) {
      const dv = e.target.value;
      const flags = dv.getUint8(0);
      const bpm = (flags & 1) ? dv.getUint16(1, true) : dv.getUint8(1);
      const now = performance.now();
      const dt = Math.min(2, Math.max(0.2, (now - this.last) / 1000));
      this.last = now;
      if (bpm > 0) this.onBpm(bpm, dt);
    }
  };
})(window.HR);
