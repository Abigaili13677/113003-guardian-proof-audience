'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Reason, createService, createServiceFromDirectory } = require('./service.cjs');

const recordsDir = join(__dirname, 'records');

// 合成资料的固定时间轴：
// t20 kid-7 youth（自行确认起点 56）；t56 起 self-consent
// g1 general+outdoor 至 t70；t47 起 outdoor scope 争议
// class-a science-m 联办 hall-a/hall-b，general，容量 1，开放 35，开课 66，保留至 63
// class-b hike-m hall-a，outdoor，容量 2，开放 36，开课 69
// intent-a/intent-b 为 kid-7 在两馆的先后意向（36/37）；kid-8 由 g2 候补（41）；old-use 为 t29 已进班记录

function seeded() {
  return createServiceFromDirectory(recordsDir);
}

test('年龄区间证明只按区间核对，未到开放时间的报名被拒绝', () => {
  const service = seeded();
  const verdict = service.verify({ person: 'kid-7', classId: 'class-a', actor: 'g1', at: 34 });
  assert.equal(verdict.age_fit, true);
  assert.equal(verdict.age_bracket, 'youth');
  assert.deepEqual(verdict.reasons, [Reason.NOT_OPEN]);
  assert.equal(verdict.actor_authorized, true);
  // 回执层面看不到出生日期等字段
  assert.equal(JSON.stringify(verdict).includes('birth'), false);
});

test('缺少年龄区间证明无法通过年龄范围判断', () => {
  const service = seeded();
  const verdict = service.verify({ person: 'kid-9', classId: 'class-a', actor: 'g1', at: 40 });
  assert.deepEqual(verdict.reasons, [Reason.NO_AGE_PROOF, Reason.SCOPE_NOT_COVERED]);
  assert.equal(verdict.age_fit, false);
});

test('监护权只能用于关系证明明确覆盖的活动', () => {
  const service = seeded();
  // g2 的 scope 只有 general，不能办理 outdoor
  const verdict = service.verify({ person: 'kid-8', classId: 'class-b', actor: 'g2', at: 40 });
  assert.deepEqual(verdict.reasons, [Reason.SCOPE_NOT_COVERED]);
  // general 活动在覆盖范围内
  const ok = service.verify({ person: 'kid-8', classId: 'class-a', actor: 'g2', at: 40 });
  assert.equal(ok.ok, true);
  assert.equal(ok.actor_role, 'guardian');
});

test('监护关系争议时保留学员意向：安全责任报名暂停，普通活动继续', () => {
  const service = seeded();
  // t46（争议前）：g1 的 outdoor 权限有效
  assert.equal(service.evaluateGuardian('kid-7', 'g1', 'outdoor', 46), 'active');
  // t47 起 outdoor 争议，hold-a 名义覆盖 outdoor 也不能用
  assert.equal(service.evaluateGuardian('kid-7', 'g1', 'outdoor', 47), 'contested');
  assert.equal(service.evaluateGuardian('kid-7', 'g1', 'general', 47), 'active');

  const paused = service.submitIntent({ id: 'i-hike', course: 'hike-m', person: 'kid-7', by: 'g1', at: 48 });
  assert.deepEqual(paused.status, 'paused');
  assert.deepEqual(paused.reasons, [Reason.GUARDIANSHIP_PAUSED]);

  const normal = service.submitIntent({ id: 'i-science', course: 'science-m', person: 'kid-7', by: 'g1', at: 48 });
  assert.equal(normal.status, 'enrolled');
  const state = service.state();
  // 预置 roster 另有两份意向与一份候补；本次新办理的暂停意向和已报名意向都保留在服务内
  assert.ok(state.intents.some((r) => r.id === 'i-hike' && r.status === 'paused'));
  assert.ok(state.intents.some((r) => r.id === 'i-science' && r.status === 'enrolled'));
});

test('时间轴处理：同一联办课程最早意向占席，后来的重复意向不暴露另一场馆', () => {
  const service = seeded();
  const results = service.processIntents(50);
  assert.deepEqual(results.map((r) => r.id), ['intent-a', 'intent-b']);
  assert.equal(results[0].status, 'enrolled');
  assert.equal(results[0].receipt.class_id, 'class-a');
  // 重复结论使用通用代码，不含另一场馆名称或其报名细节
  assert.equal(results[1].status, 'duplicate');
  assert.deepEqual(results[1].reasons, [Reason.DUPLICATE_COURSE_ENROLLMENT]);
  const state = service.state();
  assert.equal(state.seats.length, 1);
  assert.equal(state.seats[0].state, 'held');
});

test('满员班次的新报名进入候补，不产生第二个席位', () => {
  const service = seeded();
  service.processIntents(50);
  const more = service.submitIntent({ id: 'i-more', course: 'science-m', person: 'kid-8', by: 'g2', at: 50 });
  assert.equal(more.status, 'waiting');
  assert.deepEqual(more.reasons, [Reason.CLASS_FULL]);
  assert.equal(service.state().seats.length, 1);
});

test('达到自行确认年龄后旧监护人不能替学员办理，本人可办', () => {
  const service = seeded();
  service.processIntents(50);
  // t56 之后 g1 的任何新操作都被拒绝
  const byGuardian = service.verify({ person: 'kid-7', classId: 'class-a', actor: 'g1', at: 56 });
  assert.deepEqual(byGuardian.reasons, [Reason.SELF_CONFIRM_REQUIRED]);
  // 本人自行确认有效
  const bySelf = service.verify({ person: 'kid-7', classId: 'class-a', actor: 'kid-7', at: 56 });
  assert.equal(bySelf.ok, true);
  assert.equal(bySelf.actor_role, 'self');
});

test('已办且仍符合年龄范围的席位保留一次本人确认机会', () => {
  const service = seeded();
  service.processIntents(50);
  // 保留期之前本人尚未到龄，不能确认
  assert.deepEqual(
    service.confirmSelf({ person: 'kid-7', course: 'science-m', at: 55 }),
    { ok: false, reasons: [Reason.CONFIRM_NOT_OPEN] },
  );
  // 到龄且在保留期（confirm_by=63，到期分钟不计入）内确认成功
  const confirmed = service.confirmSelf({ person: 'kid-7', course: 'science-m', at: 62 });
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.receipt.state, 'confirmed');
  assert.equal(service.state().seats[0].state, 'confirmed');
});

test('保留期结束未确认则释放席位，到期分钟不计入有效时段', () => {
  const service = seeded();
  service.processIntents(50);
  // t63 恰为保留期边界：边界即释放
  const at63 = service.releaseExpired(63);
  assert.equal(at63.released.length, 1);
  assert.equal(at63.released[0].release_reason, 'retention_expired');
  assert.equal(at63.promoted.length, 1);
  // t62 不应释放
  const other = seeded();
  other.processIntents(50);
  assert.equal(other.releaseExpired(62).released.length, 0);
});

test('候补接续：实际释放名额，并按候补人当前资格重新核对', () => {
  const service = seeded();
  service.processIntents(50);
  const { released, promoted } = service.releaseExpired(63);
  assert.equal(released.length, 1);
  assert.equal(promoted.length, 1);
  const seat = promoted[0];
  assert.equal(seat.person, 'kid-8');
  assert.equal(seat.state, 'held');
  assert.equal(seat.source_intent, 'waiting');
  // 新席位只引用候补人自己的证明，不携带原监护人 g1 或 kid-7 的证明
  assert.deepEqual(seat.proof_refs, ['next']);
  assert.notDeepEqual(seat.actor.id, 'g1');
  const waiting = service.state().waitlist.find((w) => w.id === 'waiting');
  assert.equal(waiting.status, 'promoted');
});

test('候补人当前资格不符时跳过并保留候补，不强行接续', () => {
  const service = createService({
    relations: [
      { id: 'p1', person: 'kid-7', issuer: 'school-a', age_bracket: 'youth', self_confirm_from: 90, verified_at: 20 },
      { id: 'h1', person: 'kid-7', guardian: 'g1', scope: ['general'], until: 80 },
      { id: 'p2', person: 'kid-8', issuer: 'community-b', age_bracket: 'youth', guardian: 'g2', scope: ['general'], until: 55 },
    ],
    courses: [{ id: 'c1', course: 'science-m', venues: ['hall-a'], activity: 'general', size: 1, opens_at: 30, starts_at: 70, confirm_by: 60 }],
    roster: [
      { id: 'w1', course: 'science-m', person: 'kid-8', by: 'g2', at: 41 },
    ],
  });
  service.submitIntent({ id: 'i1', course: 'science-m', person: 'kid-7', by: 'g1', at: 40 });
  const outcome = service.releaseExpired(60);
  assert.equal(outcome.released.length, 1);
  assert.equal(outcome.promoted.length, 0); // g2 的关系 t55 已过期，候补保留
  const waiting = service.state().waitlist[0];
  assert.equal(waiting.status, 'waiting');
  assert.deepEqual(waiting.checks[0].reasons, [Reason.RELATION_EXPIRED]);
  assert.equal(service.state().seats.filter((s) => s.state === 'held').length, 0);
});

test('本人主动退出释放名额并接续候补，已进班历史记录不动', () => {
  const service = seeded();
  service.processIntents(50);
  const before = JSON.stringify(service.state().history);
  const result = service.withdraw({ person: 'kid-7', course: 'science-m', actor: 'kid-7', at: 57 });
  assert.equal(result.ok, true);
  assert.equal(result.promoted.length, 1);
  assert.equal(result.promoted[0].person, 'kid-8');
  assert.equal(service.state().seats[0].state, 'withdrawn');
  assert.equal(service.state().seats[0].release_reason, 'withdrawn');
  // 已进班的 old-use 保留原依据，不受退出影响
  assert.deepEqual(JSON.stringify(service.state().history), before);
  assert.deepEqual(service.state().history[0], {
    id: 'old-use', course: 'past-lab', person: 'kid-7', confirmed_by: 'g1', attended_at: 29,
  });
});

test('到龄后旧监护人不能取消席位，只有本人可以', () => {
  const service = seeded();
  service.processIntents(50);
  const blocked = service.withdraw({ person: 'kid-7', course: 'science-m', actor: 'g1', at: 57 });
  assert.equal(blocked.ok, false);
  assert.deepEqual(blocked.reasons, [Reason.SELF_CONFIRM_REQUIRED]);
  assert.equal(service.state().seats[0].state, 'held');
});

test('监护更正后暂停/未完成的意向可按新依据重办', () => {
  const service = seeded();
  service.submitIntent({ id: 'i-hike', course: 'hike-m', person: 'kid-7', by: 'g1', at: 48 });
  assert.equal(service.state().intents.find((r) => r.id === 'i-hike').status, 'paused');
  // t50 校方/社区出具更正：争议解除，g1 的 outdoor 关系在到龄前恢复
  service.registerProof({ id: 'review-resolved', person: 'kid-7', guardian: 'g1', scope: ['outdoor'], state: 'corrected', at: 50 });
  assert.equal(service.evaluateGuardian('kid-7', 'g1', 'outdoor', 50), 'active');
  // 重办走更正后的依据；此时尚未到自行确认年龄，仍由监护人办理
  const retried = service.retryIntent('i-hike', 50);
  assert.equal(retried.status, 'enrolled');
  assert.deepEqual(retried.receipt.proof_refs, ['youth', 'hold-a']);
  assert.deepEqual(retried.receipt.actor, { id: 'g1', role: 'guardian' });
});

test('暂停意向拖到到龄后重办时，改由本人按自行确认办理，旧监护人退出', () => {
  const service = seeded();
  service.submitIntent({ id: 'i-hike', course: 'hike-m', person: 'kid-7', by: 'g1', at: 48 });
  service.registerProof({ id: 'review-resolved', person: 'kid-7', guardian: 'g1', scope: ['outdoor'], state: 'corrected', at: 60 });
  const retried = service.retryIntent('i-hike', 60);
  assert.equal(retried.status, 'enrolled');
  assert.deepEqual(retried.receipt.proof_refs, ['adult']);
  assert.deepEqual(retried.receipt.actor, { id: 'kid-7', role: 'self' });
});

test('监护更正取代旧授予后，旧证明不再产生权限，新授予恢复办理', () => {
  const service = seeded();
  // t50 撤回 general scope：hold-a 对 general 的授予被取代
  service.registerProof({ id: 'general-correction', person: 'kid-7', guardian: 'g1', scope: ['general'], state: 'withdrawn', at: 50 });
  assert.equal(service.evaluateGuardian('kid-7', 'g1', 'general', 51), 'expired');
  const rejected = service.submitIntent({ id: 'i-no-basis', course: 'science-m', person: 'kid-7', by: 'g1', at: 51 });
  assert.deepEqual(rejected.reasons, [Reason.RELATION_EXPIRED]);
  // 新的合法依据登记后恢复
  service.registerProof({ id: 'general-new', person: 'kid-7', guardian: 'g3', scope: ['general'], at: 52 });
  const ok = service.submitIntent({ id: 'i-new-basis', course: 'science-m', person: 'kid-7', by: 'g3', at: 52 });
  assert.equal(ok.status, 'enrolled');
  assert.deepEqual(ok.receipt.proof_refs, ['youth', 'general-new']);
});

test('到期分钟不计入监护有效时段（at >= until 即失效）', () => {
  const service = seeded();
  assert.equal(service.evaluateGuardian('kid-7', 'g1', 'general', 69), 'active');
  assert.equal(service.evaluateGuardian('kid-7', 'g1', 'general', 70), 'expired');
});

test('场馆回执只含本馆席位与最小化字段，看不到争议细节或跨馆报名', () => {
  const service = seeded();
  service.processIntents(50);
  const hallA = service.venueView('hall-a');
  const hallB = service.venueView('hall-b');
  assert.equal(hallA.length, 1);
  assert.equal(hallB.length, 1);
  // 两个场馆看到的是同一席位的最小化回执
  assert.equal(hallA[0].seat_id, hallB[0].seat_id);
  for (const receipt of hallA.concat(hallB)) {
    const text = JSON.stringify(receipt);
    assert.equal(text.includes('contest'), false);
    assert.equal(text.includes('hold-review'), false);
    assert.equal(text.includes('birth'), false);
    assert.equal(text.includes('hall-b') && receipt.venue === 'hall-a', false);
    assert.ok(Array.isArray(receipt.proof_refs));
  }
  // 无联办关系的场馆查不到该席位
  assert.equal(service.venueReceipt(hallA[0], 'hall-c'), null);
});

test('合成证明登记校验编号唯一性', () => {
  const service = seeded();
  assert.throws(() => service.registerProof({ id: 'youth', person: 'kid-7', age_bracket: 'youth' }), /重复/);
  assert.throws(() => service.registerProof({ id: '' }), /无效/);
});

test('不再符合课程年龄范围的席位在到期检查时释放并触发候补', () => {
  const service = createService({
    relations: [
      { id: 'p-youth', person: 'kid-7', issuer: 'school-a', age_bracket: 'youth', verified_at: 20 },
      { id: 'p-adult', person: 'kid-7', issuer: 'school-a', age_bracket: 'self-consent', verified_at: 56 },
      { id: 'h1', person: 'kid-7', guardian: 'g1', scope: ['general'], at: 20 },
      { id: 'p8', person: 'kid-8', issuer: 'community-b', age_bracket: 'youth', guardian: 'g2', scope: ['general'] },
    ],
    courses: [{
      id: 'c1', course: 'junior-m', venues: ['hall-a'], activity: 'general', size: 1,
      age_brackets: ['youth'], opens_at: 30, starts_at: 70, confirm_by: 80,
    }],
    roster: [{ id: 'w1', course: 'junior-m', person: 'kid-8', by: 'g2', at: 41 }],
  });
  service.submitIntent({ id: 'i1', course: 'junior-m', person: 'kid-7', by: 'g1', at: 40 });
  // t56 起学员进入 self-consent，超出仅收 youth 的课程范围
  const outcome = service.releaseExpired(56);
  assert.equal(outcome.released[0].release_reason, 'age_out_of_range');
  assert.equal(outcome.promoted.length, 1);
  assert.equal(outcome.promoted[0].person, 'kid-8');
});

test('候补接续为全新席位，不含原报名人的任何身份与报名信息', () => {
  const service = seeded();
  service.processIntents(50);
  const { promoted } = service.releaseExpired(63);
  const original = service.state().seats.find((s) => s.state === 'released');
  const fresh = promoted[0];
  assert.notEqual(fresh.seat_id, original.seat_id);
  assert.notEqual(fresh.receipt_id, original.receipt_id);
  assert.equal(fresh.person, 'kid-8');
  assert.equal(fresh.proof_refs.some((ref) => original.proof_refs.includes(ref)), false);
  assert.equal(JSON.stringify(fresh).includes('kid-7'), false);
  assert.equal(JSON.stringify(fresh).includes('g1'), false);
});

test('独立资料目录也可构建完整服务', () => {
  const temporary = mkdtempSync(join(tmpdir(), 'service-source-'));
  try {
    writeFileSync(join(temporary, 'relations.json'), JSON.stringify([
      { id: 'p1', person: 'kid-9', issuer: 'community-b', age_bracket: 'youth', guardian: 'g9', scope: ['general'] },
    ]));
    writeFileSync(join(temporary, 'courses.json'), JSON.stringify([
      { id: 'c9', course: 'lab-m', venues: ['hall-z'], activity: 'general', size: 1, opens_at: 10, starts_at: 40 },
    ]));
    writeFileSync(join(temporary, 'roster.json'), JSON.stringify([]));
    const service = createServiceFromDirectory(temporary);
    const result = service.submitIntent({ id: 'i9', course: 'lab-m', person: 'kid-9', by: 'g9', at: 12 });
    assert.equal(result.status, 'enrolled');
    assert.equal(result.receipt.venue, 'hall-z');
  } finally {
    rmSync(temporary, { recursive: true });
  }
});

test('runUntil 汇总处理意向、释放与候补接续，且保留期内席位仍在', () => {
  const service = seeded();
  const at62 = service.runUntil(62);
  assert.equal(at62.released.length, 0);
  assert.equal(at62.seats.filter((s) => s.state === 'held').length, 1);
  const at63 = service.runUntil(63);
  assert.equal(at63.released.length, 1);
  assert.equal(at63.promoted.length, 1);
  assert.equal(at63.receipts['hall-a'].length, 2); // 一张已释放回执 + 一张候补新席位回执
});
