'use strict';

const { join } = require('node:path');
const { parseArgs } = require('node:util');
const { readSource } = require('./inventory.cjs');

// 校验结论使用稳定代码，不携带出生日期、争议细节或其他场馆报名信息。
const Reason = {
  NOT_OPEN: 'NOT_OPEN',
  NO_AGE_PROOF: 'NO_AGE_PROOF',
  AGE_OUT_OF_RANGE: 'AGE_OUT_OF_RANGE',
  ACTOR_UNAUTHORIZED: 'ACTOR_UNAUTHORIZED',
  SCOPE_NOT_COVERED: 'SCOPE_NOT_COVERED',
  RELATION_EXPIRED: 'RELATION_EXPIRED',
  GUARDIANSHIP_PAUSED: 'GUARDIANSHIP_PAUSED',
  SELF_CONFIRM_REQUIRED: 'SELF_CONFIRM_REQUIRED',
  DUPLICATE_COURSE_ENROLLMENT: 'DUPLICATE_COURSE_ENROLLMENT',
  CLASS_FULL: 'CLASS_FULL',
  CONFIRM_NOT_OPEN: 'CONFIRM_NOT_OPEN',
  CONFIRM_WINDOW_CLOSED: 'CONFIRM_WINDOW_CLOSED',
  NO_SEAT: 'NO_SEAT',
};

const ReasonMessage = {
  NOT_OPEN: '未到班次报名开放时间',
  NO_AGE_PROOF: '缺少当前有效的年龄区间证明',
  AGE_OUT_OF_RANGE: '当前年龄区间不在课程年龄范围内',
  ACTOR_UNAUTHORIZED: '行为人无权代为办理该操作',
  SCOPE_NOT_COVERED: '监护关系证明未明确覆盖该活动',
  RELATION_EXPIRED: '监护关系已过有效时点',
  GUARDIANSHIP_PAUSED: '监护依据处于暂停状态，意向保留',
  SELF_CONFIRM_REQUIRED: '学员已达到自行确认年龄，须由本人办理',
  DUPLICATE_COURSE_ENROLLMENT: '同一联办课程已有有效报名，不能重复占席',
  CLASS_FULL: '班次名额已满，已列入候补',
  CONFIRM_NOT_OPEN: '尚未进入本人确认期',
  CONFIRM_WINDOW_CLOSED: '校方保留期已结束',
  NO_SEAT: '没有待确认的有效席位',
};

const ACTIVE_SEAT_STATES = new Set(['held', 'confirmed']);

function isSafetyCourse(courseClass) {
  return courseClass.safety === true || courseClass.activity === 'outdoor';
}

function createService({ relations = [], courses = [], roster = [] } = {}) {
  // 登记资料：合成证明登记后进入各自索引，编号在资料内唯一。
  const ageProofs = [];
  const guardianRelations = [];
  const classes = [];
  const intents = [];
  const waitlist = [];
  const history = [];
  const seats = [];

  const proofIds = new Set();
  const classIds = new Set();
  const rosterIds = new Set();
  let seatSeq = 0;
  let receiptSeq = 0;

  function registerProof(record) {
    if (typeof record?.id !== 'string' || !record.id) throw new Error('证明编号无效');
    if (proofIds.has(record.id)) throw new Error(`证明编号重复: ${record.id}`);
    proofIds.add(record.id);
    if (record.age_bracket) ageProofs.push({ ...record });
    if (record.guardian) guardianRelations.push({ ...record });
  }

  function registerClass(record) {
    if (typeof record?.id !== 'string' || !record.id) throw new Error('班次编号无效');
    if (classIds.has(record.id)) throw new Error(`班次编号重复: ${record.id}`);
    classIds.add(record.id);
    classes.push({ venues: [], ...record });
  }

  function registerRosterEntry(record) {
    if (typeof record?.id !== 'string' || !record.id) throw new Error('报名记录编号无效');
    if (rosterIds.has(record.id)) throw new Error(`报名记录编号重复: ${record.id}`);
    rosterIds.add(record.id);
    if (record.attended_at !== undefined) {
      history.push({ ...record }); // 已进班记录只留原依据，服务不改动
    } else if (record.via === undefined && record.state !== 'intent') {
      waitlist.push({ id: record.id, course: record.course, person: record.person,
        by: record.by, via: record.via, at: record.at ?? record.submitted_at, status: 'waiting', checks: [] });
    } else {
      intents.push({ id: record.id, course: record.course, person: record.person,
        via: record.via, by: record.by, at: record.submitted_at ?? record.at, status: 'new', reasons: [] });
    }
  }

  relations.forEach(registerProof);
  courses.forEach(registerClass);
  roster.forEach(registerRosterEntry);

  function classById(classId) {
    return classes.find((c) => c.id === classId);
  }

  function classesForCourse(courseId) {
    return classes.filter((c) => c.course === courseId);
  }

  function resolveClass(courseId, via) {
    const candidates = classesForCourse(courseId);
    return candidates.find((c) => via !== undefined && c.venues.includes(via)) ?? candidates[0];
  }

  // 当前生效的年龄区间证明：取 verified_at 不晚于查询时点的最新一份。
  function ageProofAt(person, at) {
    return ageProofs
      .filter((r) => r.person === person && (r.verified_at === undefined || r.verified_at <= at))
      .sort((a, b) => (b.verified_at ?? -1) - (a.verified_at ?? -1))[0];
  }

  function bracketAt(person, at) {
    return ageProofAt(person, at)?.age_bracket;
  }

  // 自行确认年龄时点：显式 self_confirm_from 或 self-consent 区间证明的核实时点。
  function selfConfirmFrom(person) {
    let value = Infinity;
    for (const proof of ageProofs.filter((r) => r.person === person)) {
      if (typeof proof.self_confirm_from === 'number') value = Math.min(value, proof.self_confirm_from);
      if (proof.age_bracket === 'self-consent' && typeof proof.verified_at === 'number') {
        value = Math.min(value, proof.verified_at);
      }
    }
    return value;
  }

  function canSelfConfirm(person, at) {
    return at >= selfConfirmFrom(person);
  }

  // 监护关系评估：只认明确覆盖该活动且在有效时段内、未被撤回/更正、未发生争议的证明。
  // 到期分钟不计入有效时段（at >= until 即失效）。
  // - 争议标记（contested）暂停该 scope 的全部监护权限；
  // - 更正标记（corrected）若带有效时段则构成新的替代授予；不带时段则表示争议解除、原授予恢复；
  // - 撤回标记（withdrawn）使生效更早的普通授予失效。
  function evaluateGuardian(person, guardian, activity, at) {
    const covering = guardianRelations
      .filter((r) => r.person === person && r.guardian === guardian && Array.isArray(r.scope) && r.scope.includes(activity));
    if (covering.length === 0) return 'none';

    let latestContest = -Infinity;
    let latestResolution = -Infinity;
    let latestWithdrawal = -Infinity;
    for (const relation of covering) {
      const effectiveAt = relation.at ?? relation.verified_at;
      if (effectiveAt !== undefined && effectiveAt > at) continue;
      if (relation.state === 'contested') latestContest = Math.max(latestContest, effectiveAt ?? 0);
      if (relation.state === 'corrected' && relation.until === undefined) {
        latestResolution = Math.max(latestResolution, effectiveAt ?? 0);
      }
      if (relation.state === 'withdrawn') {
        latestWithdrawal = Math.max(latestWithdrawal, effectiveAt ?? 0);
        latestResolution = Math.max(latestResolution, effectiveAt ?? 0);
      }
    }
    const contestedNow = latestContest > latestResolution;

    let sawAnyGrant = false;
    let sawExpired = false;
    for (const relation of covering) {
      if (relation.state === 'contested') continue;
      const effectiveAt = relation.at ?? relation.verified_at;
      if (effectiveAt !== undefined && effectiveAt > at) continue;
      if (relation.state === 'withdrawn') continue;
      if (relation.state === 'corrected' && relation.until === undefined) continue; // 纯争议解除标记
      sawAnyGrant = true;
      // 撤回生效后，生效更早（含未标注生效时间、视为开放即有效）的普通授予不再产生权限
      if (relation.state === undefined && latestWithdrawal !== -Infinity
        && (effectiveAt === undefined || effectiveAt <= latestWithdrawal)) continue;
      if (relation.until !== undefined && at >= relation.until) {
        sawExpired = true;
        continue;
      }
      if (contestedNow) continue; // 争议未解除前，安全责任活动先暂停
      return 'active';
    }
    if (contestedNow) return 'contested';
    if (sawExpired) return 'expired';
    return sawAnyGrant ? 'expired' : 'none';
  }

  function activeSeats(classId) {
    return seats.filter((s) => s.class_id === classId && ACTIVE_SEAT_STATES.has(s.state));
  }

  function activeSeatForCourse(person, courseId) {
    return seats.find((s) => s.person === person && s.course === courseId && ACTIVE_SEAT_STATES.has(s.state));
  }

  function ageFits(courseClass, person, at) {
    const proof = ageProofAt(person, at);
    if (!proof) return { fit: false, reason: Reason.NO_AGE_PROOF, bracket: undefined, proof: undefined };
    const bracket = proof.age_bracket;
    const fit = !Array.isArray(courseClass.age_brackets) || courseClass.age_brackets.includes(bracket);
    return { fit, reason: fit ? undefined : Reason.AGE_OUT_OF_RANGE, bracket, proof };
  }

  // 校验服务：结论只含区间级年龄信息与行为人权限，不含生日、争议细节或跨馆报名内容。
  function verify({ person, classId, actor, at, action = 'register' }) {
    const courseClass = classById(classId);
    if (!courseClass) throw new Error(`未知班次: ${classId}`);
    const reasons = [];
    if (typeof at !== 'number') throw new Error('校验需要明确的查询时点 at');

    if (at < courseClass.opens_at) reasons.push(Reason.NOT_OPEN);

    const age = ageFits(courseClass, person, at);
    if (!age.fit) reasons.push(age.reason);

    let actorRole;
    if (actor === undefined || actor === person) {
      actorRole = 'self';
      if (!canSelfConfirm(person, at)) reasons.push(Reason.ACTOR_UNAUTHORIZED);
    } else {
      actorRole = 'guardian';
      if (canSelfConfirm(person, at)) {
        reasons.push(Reason.SELF_CONFIRM_REQUIRED);
      } else {
        const status = evaluateGuardian(person, actor, courseClass.activity, at);
        if (status === 'active') {
          actorRole = 'guardian';
        } else if (status === 'contested') {
          reasons.push(Reason.GUARDIANSHIP_PAUSED);
        } else if (status === 'expired') {
          reasons.push(Reason.RELATION_EXPIRED);
        } else {
          reasons.push(Reason.SCOPE_NOT_COVERED);
        }
      }
    }

    return {
      ok: reasons.length === 0,
      action,
      at,
      class_id: classId,
      activity: courseClass.activity,
      safety: isSafetyCourse(courseClass),
      age_bracket: age.bracket ?? null,
      age_fit: age.fit,
      actor: actor === undefined ? person : actor,
      actor_role: actorRole,
      actor_authorized: !reasons.some((code) => [
        Reason.ACTOR_UNAUTHORIZED, Reason.SCOPE_NOT_COVERED, Reason.RELATION_EXPIRED,
        Reason.GUARDIANSHIP_PAUSED, Reason.SELF_CONFIRM_REQUIRED,
      ].includes(code)),
      reasons,
    };
  }

  function proofRefsFor(person, actor, courseClass, at) {
    const refs = new Set();
    const proof = ageProofAt(person, at);
    if (proof) refs.add(proof.id);
    if (actor !== undefined && actor !== person) {
      const relation = guardianRelations.find((r) =>
        r.person === person && r.guardian === actor
        && Array.isArray(r.scope) && r.scope.includes(courseClass.activity)
        && r.state !== 'contested' && r.state !== 'withdrawn'
        && !(r.state === 'corrected' && r.until === undefined)
        && (r.at === undefined || r.at <= at)
        && (r.until === undefined || at < r.until));
      if (relation) refs.add(relation.id);
    }
    return [...refs];
  }

  function resolveActor(person, courseClass, at) {
    if (canSelfConfirm(person, at)) return person;
    const guardian = new Set(guardianRelations.filter((r) => r.person === person).map((r) => r.guardian));
    for (const candidate of guardian) {
      if (evaluateGuardian(person, candidate, courseClass.activity, at) === 'active') return candidate;
    }
    return person; // 找不到合格监护人时回到本人，校验会给出无权结论
  }

  function issueSeat({ courseClass, person, actor, at, intentId }) {
    seatSeq += 1;
    receiptSeq += 1;
    const seat = {
      seat_id: `S-${seatSeq}`,
      receipt_id: `R-${receiptSeq}`,
      class_id: courseClass.id,
      course: courseClass.course,
      venue: courseClass.venues.length === 1 ? courseClass.venues[0] : undefined,
      venues: [...courseClass.venues],
      person,
      actor: { id: actor, role: actor === person ? 'self' : 'guardian' },
      state: 'held',
      created_at: at,
      proof_refs: proofRefsFor(person, actor, courseClass, at),
      source_intent: intentId,
      retention: courseClass.confirm_by === undefined ? null : {
        self_confirm_from: selfConfirmFrom(person),
        confirm_by: courseClass.confirm_by,
      },
    };
    seats.push(seat);
    return seat;
  }

  // 报名服务：跨馆联办课程同一人只保留一个席位，最早意向优先；满员进候补。
  function submitIntent(entry) {
    const courseClass = resolveClass(entry.course, entry.via);
    if (!courseClass) throw new Error(`未知课程: ${entry.course}`);
    const at = entry.at;
    const actor = entry.by ?? resolveActor(entry.person, courseClass, at);
    const verdict = verify({ person: entry.person, classId: courseClass.id, actor, at });

    const store = entry.kind === 'waitlist' ? waitlist : intents;
    const record = {
      id: entry.id, course: entry.course, person: entry.person, via: entry.via,
      at, actor, status: 'rejected', reasons: verdict.reasons, checks: [],
    };

    if (verdict.reasons.includes(Reason.GUARDIANSHIP_PAUSED)) {
      record.status = 'paused'; // 争议时保留意向，安全责任报名先暂停
      store.push(record);
      return { status: 'paused', reasons: verdict.reasons };
    }
    if (!verdict.ok) {
      store.push(record);
      return { status: 'rejected', reasons: verdict.reasons };
    }
    if (activeSeatForCourse(entry.person, entry.course)) {
      record.status = 'duplicate';
      record.reasons = [Reason.DUPLICATE_COURSE_ENROLLMENT]; // 不指明另一场馆
      store.push(record);
      return { status: 'duplicate', reasons: [Reason.DUPLICATE_COURSE_ENROLLMENT] };
    }
    if (activeSeats(courseClass.id).length >= courseClass.size) {
      record.status = 'waiting';
      record.reasons = [Reason.CLASS_FULL];
      waitlist.push(record);
      return { status: 'waiting', reasons: [Reason.CLASS_FULL] };
    }
    const seat = issueSeat({ courseClass, person: entry.person, actor, at, intentId: entry.id });
    record.status = 'enrolled';
    record.reasons = [];
    record.seat_id = seat.seat_id;
    store.push(record);
    return { status: 'enrolled', receipt: venueReceipt(seat, entry.via) };
  }

  // 按时间顺序处理全部意向与候补登记。
  function processIntents(untilAt) {
    const pending = [...intents]
      .filter((r) => r.status === 'new' && r.at <= untilAt)
      .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
    const results = [];
    for (const entry of pending) {
      const idx = intents.indexOf(entry);
      intents.splice(idx, 1);
      const result = submitIntent(entry);
      results.push({ id: entry.id, ...result });
    }
    return results;
  }

  // 本人重新确认：仅在自行确认时点之后、校方保留期之前由本人完成。
  function confirmSelf({ person, course, at, venue }) {
    const seat = seats.find((s) => s.person === person && s.course === course && s.state === 'held');
    if (!seat) return { ok: false, reasons: [Reason.NO_SEAT] };
    if (!canSelfConfirm(person, at)) return { ok: false, reasons: [Reason.CONFIRM_NOT_OPEN] };
    if (seat.retention && at >= seat.retention.confirm_by) {
      return { ok: false, reasons: [Reason.CONFIRM_WINDOW_CLOSED] };
    }
    const courseClass = classById(seat.class_id);
    const age = ageFits(courseClass, person, at);
    if (!age.fit) return { ok: false, reasons: [age.reason] };
    seat.state = 'confirmed';
    seat.confirmed_at = at;
    seat.confirmed_by = person;
    const receipt = venue === undefined ? venueReceipt(seat, seat.venue) : venueReceipt(seat, venue);
    return { ok: true, receipt: { ...receipt, venues: [...seat.venues] } };
  }

  function promoteWaitlist(courseClass, at) {
    const promoted = [];
    for (const entry of waitlist.filter((w) => w.course === courseClass.id || w.course === courseClass.course)) {
      if (entry.status !== 'waiting') continue;
      const actor = entry.actor ?? entry.by ?? resolveActor(entry.person, courseClass, at);
      const verdict = verify({ person: entry.person, classId: courseClass.id, actor, at });
      entry.checks.push({ at, reasons: verdict.reasons });
      if (!verdict.ok) continue; // 现在资格不符则跳过，候补保留
      if (activeSeatForCourse(entry.person, courseClass.course)) continue;
      if (activeSeats(courseClass.id).length >= courseClass.size) continue;
      // 候补接续一律新建席位，只引用候补人自己的证明，不携带原监护人或原报名信息。
      const seat = issueSeat({ courseClass, person: entry.person, actor, at, intentId: entry.id });
      entry.status = 'promoted';
      entry.seat_id = seat.seat_id;
      promoted.push(seat);
      if (activeSeats(courseClass.id).length >= courseClass.size) break;
    }
    return promoted;
  }

  // 释放到期未确认席位，并立即按候补人当前资格接续。
  function releaseExpired(at) {
    const released = [];
    for (const seat of seats) {
      if (seat.state !== 'held') continue;
      const courseClass = classById(seat.class_id);
      const age = ageFits(courseClass, seat.person, at);
      const expired = seat.retention !== null && at >= seat.retention.confirm_by;
      if (!expired && age.fit) continue;
      seat.state = 'released';
      seat.released_at = at;
      seat.release_reason = expired ? 'retention_expired' : 'age_out_of_range';
      released.push(seat);
    }
    const promoted = [];
    for (const courseClass of classes) {
      if (released.some((s) => s.class_id === courseClass.id)) {
        promoted.push(...promoteWaitlist(courseClass, at));
      }
    }
    return { released, promoted };
  }

  // 本人主动退出或合法监护人取消：席位释放并触发候补接续，原席位记录保留原依据。
  function withdraw({ person, course, actor, at }) {
    const seat = activeSeatForCourse(person, course);
    if (!seat) return { ok: false, reasons: [Reason.NO_SEAT] };
    const courseClass = classById(seat.class_id);
    const verdict = verify({ person, classId: courseClass.id, actor: actor ?? person, at, action: 'cancel' });
    if (!verdict.ok) return { ok: false, reasons: verdict.reasons };
    seat.state = 'withdrawn';
    seat.released_at = at;
    seat.release_reason = 'withdrawn';
    const promoted = promoteWaitlist(courseClass, at);
    return { ok: true, seat, promoted };
  }

  // 争议解除或监护更正后，暂停/未完成的意向可按新依据重办。
  function retryIntent(intentId, at) {
    const entry = waitlist.concat(intents).find((r) => r.id === intentId);
    if (!entry) throw new Error(`未知意向: ${intentId}`);
    const pool = waitlist.includes(entry) ? waitlist : intents;
    pool.splice(pool.indexOf(entry), 1);
    return submitIntent({ ...entry, at, kind: pool === waitlist ? 'waitlist' : undefined });
  }

  function runUntil(at) {
    const processed = processIntents(at);
    const { released, promoted } = releaseExpired(at);
    const venues = [...new Set(classes.flatMap((c) => c.venues))];
    const receipts = Object.fromEntries(venues.map((v) => [v, venueView(v)]));
    return { at, processed, released, promoted, receipts, seats: seats.map(publicSeat) };
  }

  // 场馆视角回执：仅本馆席位，最小化字段，无出生日期、无争议细节、无跨馆内容。
  function venueReceipt(seat, venue) {
    if (!seat) return null;
    if (venue !== undefined && !(Array.isArray(seat.venues) && seat.venues.includes(venue))) return null;
    const visibleVenue = venue ?? seat.venue;
    return {
      receipt_id: seat.receipt_id,
      seat_id: seat.seat_id,
      class_id: seat.class_id,
      course: seat.course,
      venue: visibleVenue ?? null,
      person: seat.person,
      actor: { ...seat.actor },
      state: seat.state,
      created_at: seat.created_at,
      confirmed_at: seat.confirmed_at ?? null,
      proof_refs: [...seat.proof_refs],
    };
  }

  function venueView(venue) {
    return seats
      .filter((s) => s.venues.includes(venue))
      .map((s) => venueReceipt(s, venue));
  }

  function publicSeat(seat) {
    const { ...rest } = seat;
    return rest;
  }

  return {
    registerProof,
    registerClass,
    registerRosterEntry,
    verify,
    submitIntent,
    processIntents,
    confirmSelf,
    releaseExpired,
    withdraw,
    retryIntent,
    runUntil,
    venueReceipt,
    venueView,
    // 测试与检视用只读出口
    ageProofAt,
    bracketAt,
    selfConfirmFrom,
    evaluateGuardian,
    state: () => ({
      ageProofs: ageProofs.map((r) => ({ ...r })),
      guardianRelations: guardianRelations.map((r) => ({ ...r })),
      classes: classes.map((r) => ({ ...r })),
      intents: intents.map((r) => ({ ...r })),
      waitlist: waitlist.map((r) => ({ ...r })),
      seats: seats.map((r) => ({ ...r })),
      history: history.map((r) => ({ ...r })),
    }),
  };
}

function createServiceFromDirectory(directory) {
  const load = (name) => {
    try {
      return readSource(join(directory, `${name}.json`));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  };
  return createService({
    relations: load('relations'),
    courses: load('courses'),
    roster: load('roster'),
  });
}

function print(value) {
  console.log(JSON.stringify(value, null, 2));
}

function cli(argv) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      directory: { type: 'string', default: join(__dirname, 'records') },
      at: { type: 'string' },
      person: { type: 'string' },
      class: { type: 'string' },
      course: { type: 'string' },
      actor: { type: 'string' },
      venue: { type: 'string' },
    },
  });
  const command = positionals[0] ?? 'run';
  const at = Number(values.at ?? 0);
  const service = createServiceFromDirectory(values.directory);

  if (command === 'verify') {
    print(service.verify({
      person: values.person,
      classId: values.class,
      actor: values.actor === 'self' ? values.person : values.actor,
      at,
    }));
    return;
  }
  if (command === 'confirm') {
    service.processIntents(at);
    print(service.confirmSelf({ person: values.person, course: values.course, at, venue: values.venue }));
    return;
  }
  if (command === 'venue') {
    service.runUntil(at);
    print(service.venueView(values.venue));
    return;
  }
  if (command === 'run') {
    print(service.runUntil(at));
    return;
  }
  throw new Error(`未知命令: ${command}`);
}

if (require.main === module) {
  try {
    cli(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}

module.exports = {
  Reason,
  ReasonMessage,
  createService,
  createServiceFromDirectory,
  isSafetyCourse,
};
