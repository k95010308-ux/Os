import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeMetadata } from './metadataAnalyzer';

test('analyzeMetadata validates YouTube chapter ordering and 00:00 start', () => {
  const res = analyzeMetadata({
    title: 'Таємниця старого маяка: забута експедиція 1924 року',
    description:
      'Повна історія загадкового зникнення команди на Північному мисі з архівними свідченнями та реконструкцією подій.',
    keywords: ['маяк', 'експедиція', 'таємниця'],
    chapters: [
      { timestamp: '00:00', title: 'Вступ' },
      { timestamp: '01:20', title: 'Архівні записи' },
      { timestamp: '03:45', title: 'Фінал розслідування' },
    ],
  });
  assert.equal(res.titleStatus, 'optimal');
  assert.equal(res.chaptersValid, true);
  assert.equal(res.keywordCoveragePercent, 100);
});

test('analyzeMetadata catches invalid chapter start and duplicate title words', () => {
  const res = analyzeMetadata({
    title: 'Містика і містика ночі',
    description: 'Короткий опис.',
    keywords: ['маяк'],
    chapters: [
      { timestamp: '00:15', title: 'Початок' },
      { timestamp: '00:10', title: 'Помилка часу' },
    ],
  });
  assert.equal(res.chaptersValid, false);
  assert.ok(res.chapterErrors.length >= 2);
  assert.ok(res.duplicateWords.includes('містика'));
});
