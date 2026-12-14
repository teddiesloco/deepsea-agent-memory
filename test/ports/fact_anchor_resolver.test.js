// Behavior tests for fact_anchor_resolver.js (date anchoring, fact extraction, and entity resolution).

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RELATIVE_VI_PATTERNS,
  resolveEventDate,
  extractFacts,
  normalizeEntityName,
  resolveEntity,
} from '../../src/ports/fact_anchor_resolver.js';

const NOW = '2026-11-20T00:00:00Z';

test('the relative anchor table has both accented and unaccented forms', () => {
  assert.equal(RELATIVE_VI_PATTERNS['hôm qua'], -1);
  assert.equal(RELATIVE_VI_PATTERNS['hom qua'], -1);
  assert.equal(RELATIVE_VI_PATTERNS['hôm nay'], 0);
  assert.equal(RELATIVE_VI_PATTERNS['ngày mai'], 1);
  assert.equal(RELATIVE_VI_PATTERNS['tuần trước'], -7);
  assert.equal(RELATIVE_VI_PATTERNS['tuần sau'], 7);
  assert.equal(RELATIVE_VI_PATTERNS['tháng trước'], -30);
  assert.equal(RELATIVE_VI_PATTERNS['tháng sau'], 30);
  assert.equal(RELATIVE_VI_PATTERNS['năm ngoái'], -365);
  assert.equal(RELATIVE_VI_PATTERNS['sang năm'], 365);
  assert.equal(RELATIVE_VI_PATTERNS['sang nam'], 365);
});

test('relative date anchor: "hôm qua" goes back exactly one day from now', () => {
  const result = resolveEventDate('Hôm qua chị Lan chốt đơn hàng', { now: NOW });
  assert.equal(result.eventDate, '2026-11-19');
  assert.equal(result.matched, 'Hôm qua');
  assert.equal(result.source, 'relative');
});

test('relative date anchor: accepts unaccented text and week/year anchors', () => {
  assert.equal(resolveEventDate('khach bao tuần trước', { now: NOW }).eventDate, '2026-11-13');
  assert.equal(resolveEventDate('hen gap tuần sau', { now: NOW }).eventDate, '2026-11-27');
  assert.equal(resolveEventDate('kế hoạch sang năm', { now: NOW }).eventDate, '2027-11-20');
  assert.equal(resolveEventDate('số liệu năm ngoái', { now: NOW }).eventDate, '2025-11-20');
  assert.equal(resolveEventDate('chốt hôm nay', { now: NOW }).eventDate, '2026-11-20');
  assert.equal(resolveEventDate('giao ngày mai', { now: NOW }).eventDate, '2026-11-21');
});

test('absolute date anchor: dd/mm/yyyy returns ISO and source explicit', () => {
  const result = resolveEventDate('Hạn thanh toán 15/03/2026 theo hợp đồng', { now: NOW });
  assert.equal(result.eventDate, '2026-03-15');
  assert.equal(result.matched, '15/03/2026');
  assert.equal(result.source, 'explicit');
});

test('absolute date anchor: yyyy-mm-dd is accepted and takes priority over relative anchors', () => {
  const iso = resolveEventDate('Ký ngày 2026-12-01', { now: NOW });
  assert.equal(iso.eventDate, '2026-12-01');
  assert.equal(iso.source, 'explicit');

  const mixed = resolveEventDate('Hôm qua ghi nhận thanh toán 2026-01-09', { now: NOW });
  assert.equal(mixed.eventDate, '2026-01-09');
  assert.equal(mixed.source, 'explicit');
});

test('a sentence with no time anchor returns all three fields null', () => {
  const result = resolveEventDate('Chị Lan chốt đơn hàng giao cho khách', { now: NOW });
  assert.deepEqual(result, { eventDate: null, matched: null, source: null });
  assert.deepEqual(resolveEventDate('', { now: NOW }), {
    eventDate: null,
    matched: null,
    source: null,
  });
});

test('a date that does not exist on the calendar is rejected', () => {
  assert.deepEqual(resolveEventDate('Ngày 31/02/2026 là lỗi', { now: NOW }), {
    eventDate: null,
    matched: null,
    source: null,
  });
  assert.equal(resolveEventDate('Ngày 29/02/2028 hợp lệ', { now: NOW }).eventDate, '2028-02-29');
});

test('fact extraction: the "có ... là" pattern with an amount and date anchor', () => {
  const facts = extractFacts('Khách A có ngân sách là 80 triệu, hôm qua', { now: NOW });
  assert.equal(facts.length, 1);
  assert.equal(facts[0].subject, 'Khách A');
  assert.equal(facts[0].predicate, 'có ngân sách là');
  assert.equal(facts[0].object, '80 triệu');
  assert.equal(facts[0].eventDate, '2026-11-19');
  assert.equal(facts[0].anchor, '2026-11-19');
});

test('fact extraction: the "đã <action> <B>" pattern splits the verb correctly', () => {
  const facts = extractFacts('Chị Lan đã ký hợp đồng với Công ty Minh Phát', { now: NOW });
  assert.equal(facts.length, 1);
  assert.equal(facts[0].subject, 'Chị Lan');
  assert.equal(facts[0].predicate, 'đã ký');
  assert.equal(facts[0].object, 'hợp đồng với Công ty Minh Phát');
  assert.equal(facts[0].eventDate, null);
  assert.equal(facts[0].anchor, '2026-11-20T00:00:00.000Z');
});

test('fact extraction: the "<A>: <B>" pattern does not mistake the time 10:30', () => {
  const facts = extractFacts('Ngân sách: 1,5 tỷ', { now: NOW });
  assert.equal(facts.length, 1);
  assert.equal(facts[0].subject, 'Ngân sách');
  assert.equal(facts[0].predicate, 'là');
  assert.equal(facts[0].object, '1,5 tỷ');

  const timeOnly = extractFacts('Gặp lúc 10:30 sáng nay', { now: NOW });
  assert.equal(timeOnly.length, 0);
});

test('fact extraction: normalizes abbreviated money and keeps the input unchanged', () => {
  const text = 'Công ty Minh Phát có doanh thu là 80tr';
  const facts = extractFacts(text, { now: NOW });
  assert.equal(facts.length, 1);
  assert.equal(facts[0].object, '80 triệu');
  assert.equal(text, 'Công ty Minh Phát có doanh thu là 80tr');
});

test('entity name normalization: NFC, collapse whitespace, strip legal suffix, fold diacritics', () => {
  assert.equal(normalizeEntityName('  Công Ty TNHH  Minh Phát '), 'minh phat');
  assert.equal(normalizeEntityName('CTY MINH PHAT'), 'minh phat');
  assert.equal(normalizeEntityName('Công ty cổ phần Minh Phát'), 'minh phat');
  assert.equal(normalizeEntityName('Minh Phát TNHH MTV'), 'minh phat');
  assert.equal(normalizeEntityName('Đặng Thị Hồng'), 'dang thi hong');
  assert.equal(normalizeEntityName('   '), '');
  assert.equal(normalizeEntityName(null), '');
});

test('entity resolution: picks the exactly matching candidate, score equals 1', () => {
  const candidates = [
    { id: 'e1', name: 'Công Ty TNHH Minh Phát' },
    { id: 'e2', name: 'Nguyễn Văn An' },
    { id: 'e3', name: 'Minh Phát Logistics' },
  ];
  const resolved = resolveEntity('minh phát', candidates);
  assert.notEqual(resolved, null);
  assert.equal(resolved.id, 'e1');
  assert.equal(resolved.name, 'Công Ty TNHH Minh Phát');
  assert.equal(resolved.score, 1);
});

test('entity resolution: threshold 0.9 blocks a weak candidate, the default threshold still accepts it', () => {
  const candidates = [
    { id: 'e7', name: 'Minh Phát Miền Nam Chi Nhánh Bảy Group' },
    { id: 'e8', name: 'Hoàn Toàn Khác Biệt' },
  ];
  const name = 'Minh Phát Miền Nam Chi Nhánh Bảy';

  const loose = resolveEntity(name, candidates);
  assert.notEqual(loose, null);
  assert.equal(loose.id, 'e7');
  assert.equal(loose.score, 0.875);

  assert.equal(resolveEntity(name, candidates, { threshold: 0.9 }), null);
  assert.equal(resolveEntity('Minh Phát', [{ id: 'x', name: 'Hoàn Toàn Khác Biệt' }]), null);
});

test('entity resolution is a pure function: does not modify the input', () => {
  const candidates = Object.freeze([
    Object.freeze({ id: 'e1', name: 'Công Ty TNHH Minh Phát' }),
    Object.freeze({ id: 'e2', name: 'Minh Phát Logistics' }),
  ]);
  const snapshot = JSON.stringify(candidates);
  const resolved = resolveEntity('Minh Phát', candidates);
  assert.equal(resolved.id, 'e1');
  assert.equal(JSON.stringify(candidates), snapshot);

  const facts = extractFacts('Ngân sách: 80 triệu', { now: NOW });
  assert.equal(Object.isFrozen(facts), false);
  assert.equal(facts[0].eventDate, null);
  assert.equal(facts[0].anchor, '2026-11-20T00:00:00.000Z');
});
