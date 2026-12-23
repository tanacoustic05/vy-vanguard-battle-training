// Vy controller for battle.training Armor, Season 3 (rules s3.x)
// Flow-field navigation to objectives + leading direct fire + focus fire.
const FP = 65536, FULL = 4096;

let rules, map, side, W, H, pass, fields = [], hillPt = null, objs = [], spawn = null;
let unstick = {}, lastSeen = {};

function angNorm(a) { return ((a % FULL) + FULL) % FULL; }
function angDiff(a, b) { let d = angNorm(b - a); return d > FULL / 2 ? d - FULL : d; }
function angTo(ax, ay, bx, by) { return angNorm(Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL)); }
function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function tileOf(v) { return Math.floor(v / FP); }
function isPass(px, py) {
  const tx = Math.floor(px / FP), ty = Math.floor(py / FP);
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
  return pass[ty * W + tx] === 1;
}

function bfsFrom(tx, ty) {
  const f = new Int16Array(W * H).fill(-1);
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return f;
  if (!pass[ty * W + tx]) {
    // find nearest passable tile (up to 6 tiles away)
    let found = null;
    for (let r = 1; r <= 6 && !found; r++) {
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
        if (Math.abs(dx) !== r && Math.abs(dy) !== r) continue;
        const x = tx + dx, y = ty + dy;
        if (x >= 0 && y >= 0 && x < W && y < H && pass[y * W + x]) { found = [x, y]; break; }
      }
    }
    if (!found) return f;
    tx = found[0]; ty = found[1];
  }
  const q = new Int32Array(W * H);
  let qh = 0, qt = 0;
  const start = ty * W + tx;
  f[start] = 0; q[qt++] = start;
  while (qh < qt) {
    const cur = q[qh++];
    const cx = cur % W, cy = (cur - cx) / W;
    const d0 = f[cur] + 1;
    if (cx > 0) { const n = cur - 1; if (f[n] < 0 && pass[n]) { f[n] = d0; q[qt++] = n; } }
    if (cx < W - 1) { const n = cur + 1; if (f[n] < 0 && pass[n]) { f[n] = d0; q[qt++] = n; } }
    if (cy > 0) { const n = cur - W; if (f[n] < 0 && pass[n]) { f[n] = d0; q[qt++] = n; } }
    if (cy < H - 1) { const n = cur + W; if (f[n] < 0 && pass[n]) { f[n] = d0; q[qt++] = n; } }
  }
  return f;
}

// next waypoint tile following the field from a position
function nextTile(f, x, y) {
  const tx = tileOf(x), ty = tileOf(y);
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return null;
  let best = f[ty * W + tx];
  if (best < 0) return null;
  let bx = -1, by = -1;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    if (!dx && !dy) continue;
    const nx = tx + dx, ny = ty + dy;
    if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
    if (!pass[ny * W + nx]) continue;
    if (dx && dy && (!pass[ty * W + nx] || !pass[ny * W + tx])) continue;
    const v = f[ny * W + nx];
    if (v >= 0 && v < best) { best = v; bx = nx; by = ny; }
  }
  return bx < 0 ? null : [bx, by];
}

function objDist(field, x, y) {
  const tx = tileOf(x), ty = tileOf(y);
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return 1e9;
  const v = field[ty * W + tx];
  return v < 0 ? 1e9 : v;
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["mbt","mbt","mbt"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },

  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    W = map.width; H = map.height;
    pass = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) pass[i] = (rules.terrainSpeed[map.terrain[i]] ?? 0) > 0 ? 1 : 0;
    objs = h.objectives || [];
    fields = [];
    for (const o of objs) fields.push({ f: bfsFrom(tileOf(o.x), tileOf(o.y)), o });
    hillPt = [Math.floor(W / 2) * FP + FP / 2, Math.floor(H / 2) * FP + FP / 2];
    const sp = (map.spawns || [])[side];
    spawn = sp ? [sp[0] * FP + FP / 2, sp[1] * FP + FP / 2] : hillPt;
    fields.push({ f: bfsFrom(Math.floor(W / 2), Math.floor(H / 2)), o: { x: hillPt[0], y: hillPt[1], weight: 1, radius: rules.hill.radius, owner: null, state: "empty", hill: true } });
    unstick = {}; lastSeen = {};
  },

  tick(o) {
    const units = [];
    const T = o.tick;
    // refresh memory of contacts
    for (const c of o.contacts) lastSeen[c.id] = T;

    // alive units for shared decision
    const mine = o.units.filter(u => u.alive);
    // objective assignment: refresh live objective ownership
    if (o.objectives) { for (let i = 0; i < objs.length && i < o.objectives.length; i++) fields[i].cur = o.objectives[i]; }
    // count units per objective
    const assign = {};
    for (const u of mine) {
      if (u.kind === "artillery") continue;
      let best = -1, bs = -1e18;
      for (let i = 0; i < fields.length; i++) {
        const e = fields[i];
        const cur = e.cur || e.o;
        const hp = cur.owner === side && cur.state === "held";
        const d = objDist(e.f, u.x, u.y);
        if (d >= 1e8) continue;
        let s = (cur.weight || 1) * 10 / (1 + d);
        if (u.kind === "apc") s *= 1.6;
        if (hp) s *= 0.25;
        if (cur.state === "contested" && cur.owner === side) s *= 2.5;
        if (assign[i]) s /= (1 + 0.8 * assign[i]);
        if (s > bs) { bs = s; best = i; }
      }
      if (best >= 0) { assign[best] = (assign[best] || 0) + 1; assign[u.id] = best; }
    }

    // primary target: focus fire on the most killable visible enemy
    let primary = null, pb = -1e18;
    for (const c of o.contacts) {
      let dmin = 1e9;
      const sb = c.seenBy;
      if (sb) for (let k = 0; k < sb.length; k++) {
        for (let j = 0; j < mine.length; j++) if (mine[j].id === sb[k]) { const d = dist(mine[j].x, mine[j].y, c.x, c.y); if (d < dmin) dmin = d; }
      }
      let sc = 1e6 / (1 + dmin) + (1 - (c.hpFrac || 65536) / 65536) * 3000;
      if (c.kind === "artillery" || c.kind === "missile") sc += 1500;
      if (c.kind === "drone") sc += 800;
      if (sc > pb) { pb = sc; primary = c; }
    }

    for (const u of mine) {
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      const hpFrac = u.hp / spec.hp;

      // --- target selection
      let target = null, tbest = 1e18;
      for (const c of o.contacts) {
        if (c.seenBy && c.seenBy.length && c.seenBy.indexOf(u.id) < 0) continue;
        const d = dist(u.x, u.y, c.x, c.y);
        let pen = d;
        if (primary && c.id === primary.id) pen *= 0.55;
        if ((c.hpFrac || 65536) < 20000) pen *= 0.7;
        if (pen < tbest) { tbest = pen; target = c; }
      }

      // --- movement target
      let goalPt = null, wantField = null, stopAt = 0;
      if (u.kind === "artillery") {
        // artillery: keep distance from enemies, move only if no ammo or threatened
        if (u.ammo === 0) { const sp = spec; goalPt = spawnNear(u); }
        else if (target && tbest < (spec.gun.minRange || 0) * 1.2) goalPt = null;
      } else {
        const ai = assign[u.id];
        if (ai !== undefined && fields[ai]) {
          const e = fields[ai];
          const cur = e.cur || e.o;
          const inside = dist(u.x, u.y, cur.x, cur.y) <= (cur.radius || rules.hill.radius) * 0.85;
          if (!(inside && cur.owner === side && cur.state === "held")) {
            wantField = e.f; stopAt = (cur.radius || rules.hill.radius) * 0.8;
          }
        }
      }

      // incoming artillery shells: get out of the blast
      let dodge = null;
      for (const inc of (o.incoming || [])) {
        if (dist(u.x, u.y, inc.x, inc.y) < 3.2 * FP) {
          dodge = angTo(inc.x, inc.y, u.x, u.y);
          break;
        }
      }
      // if MBT is in firing position vs target, hold still for accuracy
      const inRange = target && tbest <= spec.gun.maxRange && tbest >= (spec.gun.minRange || 0);
      const holdFire = (u.kind === "mbt" || u.kind === "scout") && inRange && tbest < spec.gun.maxRange * 0.75;

      if (o.canMove) {
        let want = null, throttle = 0;
        if (dodge !== null) { want = dodge; throttle = FP; }
        else if (u.kind === "artillery") {
          if (goalPt) { want = angTo(u.x, u.y, goalPt[0], goalPt[1]); throttle = FP; }
        } else if (wantField) {
          const nt = nextTile(wantField, u.x, u.y);
          if (nt) {
            const wx = nt[0] * FP + FP / 2, wy = nt[1] * FP + FP / 2;
            const dgoal = Math.hypot(wx - u.x, wy - u.y);
            if (holdFire && dgoal > 1.2 * FP) { want = null; }
            else if (dgoal < 0.55 * FP) {
              // in the goal tile: if the objective is close, brake
              const ai = assign[u.id];
              const e = ai !== undefined ? fields[ai] : null;
              if (e && dist(u.x, u.y, (e.cur || e.o).x, (e.cur || e.o).y) < stopAt) { want = null; }
              else { want = angTo(u.x, u.y, wx, wy); throttle = Math.round(FP * 0.6); }
            } else { want = angTo(u.x, u.y, wx, wy); throttle = FP; }
          }
        }
        // unstick handling
        if (u.blocked) {
          unstick[u.id] = (unstick[u.id] || 0) + 1;
          if (unstick[u.id] < 6) { throttle = -FP; order.steer = (T % 2 ? 1 : -1) * FP; }
          else { throttle = FP; order.steer = FP; }
          if (unstick[u.id] > 14) unstick[u.id] = 0;
        } else if (unstick[u.id]) unstick[u.id] = 0;

        if (want !== null) {
          const d = angDiff(u.heading, want);
          const st = Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP)));
          if (order.steer === undefined) order.steer = Math.round(st);
          if (Math.abs(d) > 1500) throttle = Math.min(throttle, Math.round(FP * 0.15));
          else if (Math.abs(d) > 700) throttle = Math.min(throttle, Math.round(FP * 0.45));
          order.throttle = throttle;
        } else {
          // brake / stop
          order.throttle = 0;
          if (Math.abs(u.speed) > spec.maxSpeed * 0.15) order.throttle = Math.round(-FP * 0.4);
          order.steer = 0;
        }
      }

      // --- weapons
      if (target) {
        const gun = spec.gun;
        const d = tbest;
        if (gun.mode === "direct") {
          const tFly = Math.max(1, Math.round(d / Math.max(1, gun.shellSpeed)));
          // predict target position at impact
          const th = (target.heading / FULL) * 2 * Math.PI;
          const sp = target.speed || 0;
          let px = Math.round(target.x + Math.cos(th) * sp * tFly);
          let py = Math.round(target.y + Math.sin(th) * sp * tFly);
          if (!isPass(px, py)) { px = target.x; py = target.y; }
          const aimAng = angTo(u.x, u.y, px, py);
          order.aimAt = [px, py];
          const aimed = Math.abs(angDiff(u.turret, aimAng)) <= (gun.aimTolerance || 0) * 1.05;
          if (u.reload === 0 && aimed && d <= gun.maxRange && d >= (gun.minRange || 0) && (u.ammo === undefined || u.ammo !== 0)) order.fire = [px, py];
        } else if (gun.mode === "indirect") {
          const tFly = Math.round(40 + d / FP * 1);
          const th = (target.heading / FULL) * 2 * Math.PI;
          const sp = target.speed || 0;
          const px = Math.round(target.x + Math.cos(th) * sp * tFly * 0.6);
          const py = Math.round(target.y + Math.sin(th) * sp * tFly * 0.6);
          if (u.reload === 0 && d >= gun.minRange && d <= gun.maxRange && (u.ammo === undefined || u.ammo !== 0)) order.fire = [px, py];
        }
      }
      units.push(order);
    }
    return { units };
  },
};

function spawnNear(u) { return spawn || [u.x, u.y]; }
