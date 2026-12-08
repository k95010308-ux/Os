# ЗВІТ ЗА ЕТАПОМ 0 — CREATOROS: READ-ONLY ДІАГНОСТИКА ПЕРШОПРИЧИН, БЕКАП ТА ІНВЕНТАРИЗАЦІЯ СХОВИЩА

- **Дата звіту:** 2026-12-04
- **Етап:** ЕТАП 0 (read-only діагностика, безпечний backup, пошук та інвентаризація медіафайлів)
- **Статус змін у коді / БД / медіа:** **Жодних змін** у вихідний код застосунку, `data/creator-os-db.json`, `data/backups/pre_correction_backup/` або `data/media/render_1796297313613.mp4` не внесено. Створено лише окрему неперезаписуючу резервну копію та цей текстовий файл звіту.

---

## 1. ЩО БУЛО ВИЯВЛЕНО

### 1.1. Невідповідність між вихідними даними ТЗ (розділ 1) та фактичним середовищем (Правило 9)

Під час перевірки реального стану проєкту виявлено суттєву розбіжність між вихідними даними останнього аудиту з ТЗ (`audit_2026-12-04T19-50-24-951Z_da4f39`) та фактичним вмістом `/app/applet/data/`:

| Параметр | Значення в ТЗ (розділ 1) | Фактичний стан у `/app/applet` |
|---|---|---|
| Останній аудит у `data/system-audit-reports.json` | `audit_2026-12-04T19-50-24-951Z_da4f39` (8 пунктів: 1 Critical, 1 High, 3 Medium, 3 Low) | Збережено 6 звітів; найновіший — `audit_2026-12-04T09-31-17-465Z_25b910` (11 пунктів: 1 Critical, 2 High, 4 Medium, 4 Low; `confirmedErrors: 3`, `potentialIssues: 2`, `incompleteFunctionality: 2`, `architectureWeaknesses: 3`, `recommendedImprovements: 1`). Звіту `da4f39` у цьому файлі немає |
| Проєкти у `data/creator-os-db.json` | `0 проєктів` | **1 активний проєкт:** `proj_b614e3d9` («Ходит низом \| Копачи в мертвой деревни», `archived: false`) |
| Артефакти у `data/creator-os-db.json` | `0 артефактів` | **4 артефакти:** `story_lab` (`approved`, `activeVersionId: ver_afdf9e35`, 10 версій), `voice_studio` (`activeVersionId: ver_30ab4b2c`, статус версії `candidate`), `visual_studio` (`activeVersionId: ver_7c356e8f`, статус версії `candidate`), `subtitle_studio` (`approved`, `activeVersionId: ver_74af9682`, 1 версія) |
| Записи `mediaFiles`, `jobs`, `logs` | `35 mediaFiles`, згадка про 6 interrupted jobs | **35 `mediaFiles`**, **18 `jobs`** (6 `interrupted`, 8 `completed`, 4 `failed`), **5 `logs`** |
| Класифікація 35 медіазаписів | `recoverable=0, regeneratable=0, unrecoverable=0, invalid_ref=35` | Результат `scanStorageIntegrityAndRecovery({ fast: true })`: `totalDbMediaRecords=35`, `validFilesOnDisk=0`, `missingFilesCount=35`, `recoverableCount=0`, `missingRegeneratableCount=35`, `missingUnrecoverableCount=0`, `invalidReferenceCount=0`, `unreferencedPhysicalFilesCount=1` |

**Причина появи `invalid_ref=35` у звіті `da4f39`:** у `src/shared/storageRecoveryLogic.ts` (рядок 201), якщо в БД відсутній відповідний проєкт (`!params.projectExists`, що трапляється при `projects: []`), усі 35 записів класифікуються як `invalid_reference`. Тобто звіт `da4f39`, імовірно, формувався на іншому знімку БД (наприклад, у Shared App або проміжному стані контейнера без проєктів), тоді як у поточному робочому середовищі проєкт `proj_b614e3d9` та його 4 артефакти присутні.

---

### 1.2. Фактична конфігурація шляхів, `cwd`, права доступу та файлова система (п. 2.1 ТЗ)

- **Активний процес сервера:** `tsx server.ts --port 3000 --host 0.0.0.0` (PIDs 200/201/212).
- **Поточний working directory (`process.cwd()`):** `/app/applet`. Інших робочих директорій запуску не виявлено.
- **Спосіб формування шляхів у коді:** обчислюються динамічно від `process.cwd()` (`server/core/storage.ts:34-36`, `server/core/storageRecovery.ts:22-24`, `server/core/taskManager.ts:14`, `server/core/auditStore.ts:5`):
  - `DATA_ROOT`: `/app/applet/data` (`drwxr-xr-x root:root`)
  - `DB_PATH`: `/app/applet/data/creator-os-db.json` (`352 621` байт)
  - `MEDIA_ROOT`: `/app/applet/data/media` (`drwxr-xr-x root:root`)
  - `AUDITS_PATH`: `/app/applet/data/system-audit-reports.json` (`503 135` байт)
  - `TASKS_SNAPSHOT_PATH`: `/app/applet/data/creator-os-tasks.json` (на диску зараз відсутній)
  - `BACKUPS_ROOT`: `/app/applet/data/backups` (`drwxr-xr-x root:root`)
- **Тип mount:** `df -h` та `mount` підтверджують, що `/app/applet` розміщено у кореневій контейнерній файловій системі `overlay` (`none on / type overlay (rw,mode=755)`, `504G` вільно, `254M` використано). Директорія `data/media` **не є** окремим persistent volume/mount.
- **Чи змінюється шлях між процесами / чи є файли в іншому місці:** глобальний пошук по файловій системі (`find / -maxdepth 4 ...`) підтвердив **відсутність** будь-яких файлів `med_*` або альтернативних копій `creator-os-db.json` поза `/app/applet/data/`. Шлях між сервером та аудитом **однаковий** — `/app/applet/data/media`.

---

### 1.3. Перевірка існуючої та нової резервної копії (п. 2.2 ТЗ)

1. **Існуюча резервна копія (недоторкана):** `/app/applet/data/backups/pre_correction_backup/`
   - `creator-os-db.json` (`351 254` байт): містить 1 проєкт, 4 артефакти, 35 записів `mediaFiles`, 18 `jobs`.
   - `media-dir-listing.txt` (`173` байти): вже на момент створення цього бекапу в `data/media/` був присутній **лише** `render_1796297313613.mp4`; жодного з 35 файлів `med_*` там уже не було.
   - **Виявлений баг коду:** функція `listStorageBackups()` (`server/core/storageRecovery.ts:177-189`) повертає `projectCount: 0`, коли у папці бекапу відсутній `backup-meta.json`, замість читання реального числа проєктів з `creator-os-db.json`.
2. **Нова безпечна резервна копія Етапу 0 (створена та перевірена):** `/app/applet/data/backups/stage0_diag_backup_2026-12-04T20-04-39Z/`
   - `creator-os-db.json` (`352 621` байт; JSON прочитано та перевірено: `projects: 1`, `mediaFiles: 35`)
   - `system-audit-reports.json` (`503 135` байт)
   - `media-dir-listing.txt` (`173` байти)
   - `metadata.json` (`292` байти)
   - `package.json` (`943` байти)
   - `.env.example`

---

### 1.4. Інвентаризація фізичного сховища `data/media/` (п. 2.3 ТЗ)

На диску у `/app/applet/data/media/` існує **лише 1 фізичний файл**:

| Шлях на диску | Розмір | SHA-256 | Перевірка `ffprobe` | Посилання в БД / артефактах / jobs | Статус |
|---|---|---|---|---|---|
| `/app/applet/data/media/render_1796297313613.mp4` | `4 194 352` байт (рівно 4 MiB) | `23635278fda66b32cbef12310cda3da5351484a0eb00791bcd32ea82e9ddb309` | **FAIL:** `moov atom not found / Invalid data found when processing input` (пошкоджений/обірваний MP4) | **0 посилань** у `mediaFiles`, `artifacts`, `jobs` | **`PRESENT_BUT_UNREGISTERED`** |

---

### 1.5. Повна таблиця відповідності усіх 35 записів `mediaFiles` (п. 2.4–2.5 ТЗ)

Усі 35 записів належать проєкту `proj_b614e3d9` («Ходит низом \| Копачи в мертвой деревни»), створені `2026-12-03T11:08:35.031Z .. 2026-12-03T11:17:49.109Z`.
- Очікуваний шлях на диску: `/app/applet/data/media/<DB filename>`.
- `actual path found`: для всіх 35 записів — **відсутній** (не знайдено ані в `data/media/`, ані в інших директоріях ФС).
- `backup copy found`: **Ні** (в обох бекапах наявні лише метадані БД та лістинг `media-dir-listing.txt` без файлів `med_*`).
- Хеш у БД не зберігався (`hash: відсутній`).

| # | `media_id` | DB `filename` (тип, дата) | Expected path | Actual path found | Referenced by | Backup copy found | File size / hash | Status | Recommended action |
|---|---|---|---|---|---|---|---|---|---|
| 1 | `med_fe5565ea-0` | `med_fe5565ea-0_creator_os_final_1796296669105.mp4` (`video/mp4`, `11:17:49Z`) | `data/media/med_fe5565ea-0_creator_os_final_1796296669105.mp4` | Відсутній | `mediaFiles` (`proj_b614e3d9` only; не прив'язано до `artifacts`/`jobs`) | Ні | `12 407 796` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; створити новий фінальний MP4 як нову версію лише після погодження та відновлення входів |
| 2 | `med_91672e9a-6` | `med_91672e9a-6_music_dark_drone.wav` (`audio/wav`, `11:13:29Z`) | `data/media/med_91672e9a-6_music_dark_drone.wav` | Відсутній | `mediaFiles` (`proj_b614e3d9` only) | Ні | `5 760 078` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; кандидат на очищення або повторне створення за підтвердженням |
| 3 | `med_d97bd32c-e` | `med_d97bd32c-e_ambience_rain_mist.wav` (`audio/wav`, `11:13:29Z`) | `data/media/med_d97bd32c-e_ambience_rain_mist.wav` | Відсутній | `mediaFiles` (`proj_b614e3d9` only) | Ні | `5 760 078` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; кандидат на очищення або повторне створення за підтвердженням |
| 4 | `med_5a5f6615-a` | `med_5a5f6615-a_scene_1.png` (`image/png`, `11:12:43Z`) | `data/media/med_5a5f6615-a_scene_1.png` | Відсутній | `visual_studio@ver_7c356e8f (candidate)` — Scene 1 | Ні | `399 039` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; блокувати затвердження Visual Studio, перегенерувати у новій версії за підтвердженням |
| 5 | `med_995cca6d-5` | `med_995cca6d-5_scene_1.png` (`image/png`, `11:11:52Z`) | `data/media/med_995cca6d-5_scene_1.png` | Відсутній | `mediaFiles` (`proj_b614e3d9` only; попередня спроба) | Ні | `408 603` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; кандидат на безпечне очищення БД після підтвердження |
| 6 | `med_eaf48e8a-a` | `med_eaf48e8a-a_scene_8.png` (`image/png`, `11:11:41Z`) | `data/media/med_eaf48e8a-a_scene_8.png` | Відсутній | `visual_studio@ver_7c356e8f (candidate)` — Scene 8 | Ні | `409 823` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; блокувати затвердження, перегенерувати у новій версії за підтвердженням |
| 7 | `med_3b4dec5c-d` | `med_3b4dec5c-d_scene_7.png` (`image/png`, `11:11:41Z`) | `data/media/med_3b4dec5c-d_scene_7.png` | Відсутній | `visual_studio@ver_7c356e8f (candidate)` — Scene 7 | Ні | `410 179` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; блокувати затвердження, перегенерувати у новій версії за підтвердженням |
| 8 | `med_c50d948f-0` | `med_c50d948f-0_scene_6.png` (`image/png`, `11:11:40Z`) | `data/media/med_c50d948f-0_scene_6.png` | Відсутній | `visual_studio@ver_7c356e8f (candidate)` — Scene 6 | Ні | `409 579` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; блокувати затвердження, перегенерувати у новій версії за підтвердженням |
| 9 | `med_98d29501-4` | `med_98d29501-4_scene_5.png` (`image/png`, `11:11:40Z`) | `data/media/med_98d29501-4_scene_5.png` | Відсутній | `visual_studio@ver_7c356e8f (candidate)` — Scene 5 | Ні | `408 880` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; блокувати затвердження, перегенерувати у новій версії за підтвердженням |
| 10 | `med_96bd72ad-f` | `med_96bd72ad-f_scene_4.png` (`image/png`, `11:11:39Z`) | `data/media/med_96bd72ad-f_scene_4.png` | Відсутній | `visual_studio@ver_7c356e8f (candidate)` — Scene 4 | Ні | `409 684` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; блокувати затвердження, перегенерувати у новій версії за підтвердженням |
| 11 | `med_1e9ee8a2-5` | `med_1e9ee8a2-5_scene_3.png` (`image/png`, `11:11:39Z`) | `data/media/med_1e9ee8a2-5_scene_3.png` | Відсутній | `visual_studio@ver_7c356e8f (candidate)` — Scene 3 | Ні | `410 094` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; блокувати затвердження, перегенерувати у новій версії за підтвердженням |
| 12 | `med_bffb2c52-5` | `med_bffb2c52-5_scene_2.png` (`image/png`, `11:11:38Z`) | `data/media/med_bffb2c52-5_scene_2.png` | Відсутній | `visual_studio@ver_7c356e8f (candidate)` — Scene 2 | Ні | `408 275` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; блокувати затвердження, перегенерувати у новій версії за підтвердженням |
| 13 | `med_c130fbe5-e` | `med_c130fbe5-e_scene_1.png` (`image/png`, `11:11:38Z`) | `data/media/med_c130fbe5-e_scene_1.png` | Відсутній | `mediaFiles` (`proj_b614e3d9` only; батч `11:11:38`) | Ні | `408 603` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; кандидат на очищення БД після підтвердження |
| 14 | `med_f3149a8a-c` | `med_f3149a8a-c_scene_8.png` (`image/png`, `11:09:36Z`) | `data/media/med_f3149a8a-c_scene_8.png` | Відсутній | `mediaFiles` (`proj_b614e3d9` only; батч `11:09:36`) | Ні | `409 823` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; кандидат на очищення БД після підтвердження |
| 15 | `med_908338cb-6` | `med_908338cb-6_scene_7.png` (`image/png`, `11:09:35Z`) | `data/media/med_908338cb-6_scene_7.png` | Відсутній | `mediaFiles` (`proj_b614e3d9` only; батч `11:09:35`) | Ні | `410 179` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; кандидат на очищення БД після підтвердження |
| 16 | `med_52f52887-7` | `med_52f52887-7_scene_6.png` (`image/png`, `11:09:35Z`) | `data/media/med_52f52887-7_scene_6.png` | Відсутній | `mediaFiles` (`proj_b614e3d9` only; батч `11:09:35`) | Ні | `409 579` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; кандидат на очищення БД після підтвердження |
| 17 | `med_fc9f9aa7-7` | `med_fc9f9aa7-7_scene_5.png` (`image/png`, `11:09:35Z`) | `data/media/med_fc9f9aa7-7_scene_5.png` | Відсутній | `mediaFiles` (`proj_b614e3d9` only; батч `11:09:35`) | Ні | `408 880` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; кандидат на очищення БД після підтвердження |
| 18 | `med_753224f8-5` | `med_753224f8-5_scene_4.png` (`image/png`, `11:09:34Z`) | `data/media/med_753224f8-5_scene_4.png` | Відсутній | `mediaFiles` (`proj_b614e3d9` only; батч `11:09:34`) | Ні | `409 684` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; кандидат на очищення БД після підтвердження |
| 19 | `med_c956d9cd-3` | `med_c956d9cd-3_scene_3.png` (`image/png`, `11:09:34Z`) | `data/media/med_c956d9cd-3_scene_3.png` | Відсутній | `mediaFiles` (`proj_b614e3d9` only; батч `11:09:34`) | Ні | `410 094` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; кандидат на очищення БД після підтвердження |
| 20 | `med_3fd91765-1` | `med_3fd91765-1_scene_2.png` (`image/png`, `11:09:33Z`) | `data/media/med_3fd91765-1_scene_2.png` | Відсутній | `mediaFiles` (`proj_b614e3d9` only; батч `11:09:33`) | Ні | `408 275` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; кандидат на очищення БД після підтвердження |
| 21 | `med_2b476f50-c` | `med_2b476f50-c_scene_1.png` (`image/png`, `11:09:33Z`) | `data/media/med_2b476f50-c_scene_1.png` | Відсутній | `mediaFiles` (`proj_b614e3d9` only; батч `11:09:33`) | Ні | `408 603` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; кандидат на очищення БД після підтвердження |
| 22 | `med_1e922525-5` | `med_1e922525-5_scene_8_voice.wav` (`audio/wav`, `11:09:29Z`) | `data/media/med_1e922525-5_scene_8_voice.wav` | Відсутній | `mediaFiles` (`proj_b614e3d9` only; незакріплена у версії озвучка сцени 8) | Ні | `4 835 600` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; перегенерація озвучення сцени 8 після ремонту TTS-черги |
| 23 | `med_0ac8b5a7-0` | `med_0ac8b5a7-0_scene_5_voice.wav` (`audio/wav`, `11:09:17Z`) | `data/media/med_0ac8b5a7-0_scene_5_voice.wav` | Відсутній | `mediaFiles` (`proj_b614e3d9` only; незакріплена у версії озвучка сцени 5) | Ні | `4 358 960` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; перегенерація озвучення сцени 5 |
| 24 | `med_12a9dfe8-d` | `med_12a9dfe8-d_scene_4_voice.wav` (`audio/wav`, `11:09:06Z`) | `data/media/med_12a9dfe8-d_scene_4_voice.wav` | Відсутній | `mediaFiles` (`proj_b614e3d9` only; незакріплена у версії озвучка сцени 4) | Ні | `4 338 800` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; перегенерація озвучення сцени 4 |
| 25 | `med_7e35a273-d` | `med_7e35a273-d_scene_3_voice.wav` (`audio/wav`, `11:08:56Z`) | `data/media/med_7e35a273-d_scene_3_voice.wav` | Відсутній | `mediaFiles` (`proj_b614e3d9` only; незакріплена у версії озвучка сцени 3) | Ні | `4 698 320` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; перегенерація озвучення сцени 3 |
| 26 | `med_6dd06c9a-3` | `med_6dd06c9a-3_scene_8.png` (`image/png`, `11:08:55Z`) | `data/media/med_6dd06c9a-3_scene_8.png` | Відсутній | `mediaFiles` (`proj_b614e3d9` only; батч `11:08:55`) | Ні | `409 823` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; кандидат на очищення БД після підтвердження |
| 27 | `med_bb32d577-b` | `med_bb32d577-b_scene_7.png` (`image/png`, `11:08:55Z`) | `data/media/med_bb32d577-b_scene_7.png` | Відсутній | `mediaFiles` (`proj_b614e3d9` only; батч `11:08:55`) | Ні | `410 179` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; кандидат на очищення БД після підтвердження |
| 28 | `med_cb2c57f8-4` | `med_cb2c57f8-4_scene_6.png` (`image/png`, `11:08:54Z`) | `data/media/med_cb2c57f8-4_scene_6.png` | Відсутній | `mediaFiles` (`proj_b614e3d9` only; батч `11:08:54`) | Ні | `409 579` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; кандидат на очищення БД після підтвердження |
| 29 | `med_1808ccc4-8` | `med_1808ccc4-8_scene_5.png` (`image/png`, `11:08:54Z`) | `data/media/med_1808ccc4-8_scene_5.png` | Відсутній | `mediaFiles` (`proj_b614e3d9` only; батч `11:08:54`) | Ні | `408 880` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; кандидат на очищення БД після підтвердження |
| 30 | `med_69639656-8` | `med_69639656-8_scene_4.png` (`image/png`, `11:08:53Z`) | `data/media/med_69639656-8_scene_4.png` | Відсутній | `mediaFiles` (`proj_b614e3d9` only; батч `11:08:53`) | Ні | `409 684` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; кандидат на очищення БД після підтвердження |
| 31 | `med_c2926a06-5` | `med_c2926a06-5_scene_3.png` (`image/png`, `11:08:53Z`) | `data/media/med_c2926a06-5_scene_3.png` | Відсутній | `mediaFiles` (`proj_b614e3d9` only; батч `11:08:53`) | Ні | `410 094` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; кандидат на очищення БД після підтвердження |
| 32 | `med_ca1c5c5a-5` | `med_ca1c5c5a-5_scene_2.png` (`image/png`, `11:08:53Z`) | `data/media/med_ca1c5c5a-5_scene_2.png` | Відсутній | `mediaFiles` (`proj_b614e3d9` only; батч `11:08:53`) | Ні | `408 275` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; кандидат на очищення БД після підтвердження |
| 33 | `med_bdcb68ea-e` | `med_bdcb68ea-e_scene_1.png` (`image/png`, `11:08:52Z`) | `data/media/med_bdcb68ea-e_scene_1.png` | Відсутній | `mediaFiles` (`proj_b614e3d9` only; батч `11:08:52`) | Ні | `408 603` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; кандидат на очищення БД після підтвердження |
| 34 | `med_566d3b7a-5` | `med_566d3b7a-5_scene_2_voice.wav` (`audio/wav`, `11:08:45Z`) | `data/media/med_566d3b7a-5_scene_2_voice.wav` | Відсутній | `mediaFiles` (`proj_b614e3d9` only; незакріплена у версії озвучка сцени 2) | Ні | `4 320 560` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; перегенерація озвучення сцени 2 |
| 35 | `med_b206af1e-b` | `med_b206af1e-b_scene_1_voice.wav` (`audio/wav`, `11:08:35Z`) | `data/media/med_b206af1e-b_scene_1_voice.wav` | Відсутній | `voice_studio@ver_30ab4b2c (candidate)` — Scene 1 | Ні | `4 441 520` B / hash відсутній | `MISSING_CONFIRMED` | Позначити `MISSING_CONFIRMED`; блокувати затвердження Voice Studio, перегенерація за підтвердженням |

---

## 2. ПІДТВЕРДЖЕНА ПЕРШОПРИЧИНА

1. **Фізична втрата медіа (не помилка шляху/cwd):** `server` і `systemAuditor` читають ту саму теку `/app/applet/data/media`. Усі 35 файлів `med_*` були фізично втрачені в ефемерному контейнерному `overlay` між сесією `2026-12-03` та подальшим станом середовища (JSON БД зберігся, а бінарні файли в `data/media` — ні).
2. **Небезпечна логіка запису медіа (`server/core/storage.ts:402-441`):** `saveMediaBuffer()` записує файл напряму без тимчасового файла та атомарного `rename`, без обчислення SHA-256 / перевірки читанням після запису та додає запис у `db.mediaFiles` до збереження артефакта/версії. Через це в БД накопичилось **26 неприв'язаних записів**, а при збої/незавершеній операції можливий розрив між БД та диском.
3. **Пошкоджений позаштатний файл (`render_1796297313613.mp4`):** обірваний рендер розміром рівно `4 MiB` (`moov atom not found`) залишився на диску без будь-якого запису в БД або `jobs`.
4. **Провайдери AI та тиха підміна у Visual Studio (`server/providers/geminiAdapter.ts`, `server/routes/api.ts:1319`):**
   - Усі 5 локальних endpoint (`127.0.0.1:11434/5000/8188/9000/7865`) адресовані до контейнера Cloud IDE (0 VRAM) і є `OFFLINE`.
   - `allowHostedFreeTier` вимкнений (`false`), `GEMINI_API_KEY` налаштований, але `testGeminiHostedFreeConnection` перевіряє лише text-модель (`gemini-4-hydrogen`) без роздільної перевірки TTS/STT/Image/Audio та реальних квот.
   - `POST /api/modules/visual-studio/generate` (`server/routes/api.ts:1319`) за відсутності ComfyUI/A1111/Diffusers **тихо підставляє** процедурне зображення `generateProceduralScenePng` (`fallbackUsed: true`) замість чесного `BLOCKED/OFFLINE`.
5. **Voice Studio та HTTP 429 (`db.logs`, `server/routes/api.ts`):** у журналі зафіксовані реальні помилки `429 RESOURCE_EXHAUSTED` для `gemini-3.8-flash-lite-tts` (`limit: 3/min`, `retryDelay: 42s`) на сценах 6 та 7. Через поодиноку генерацію без збереження проміжного результату в артефакті `voice_studio@ver_30ab4b2c`, 5 згенерованих WAV (`scenes 2,3,4,5,8`) осіли лише в `mediaFiles`, а у версії лишилася тільки сцена 1.
6. **Task/Job Manager (`server/core/taskManager.ts`, `db.jobs`):** 6 історичних `interrupted` завдань (і решта 12 давніх завдань) збережені без `inputPayload`, тому не можуть бути відновлені. `FFmpeg`-рендер не має checkpoint resume.
7. **Двигун аудиту (`server/core/systemAuditor.ts`):** не розділяє `STATIC_CHECK`, `CONFIG_CHECK`, `HEALTH_CHECK`, `UNIT_TEST`, `INTEGRATION_TEST`, `RUNTIME_TEST`, `REAL_PROJECT_TEST`, `END_TO_END_TEST` із явними вхідними даними/очікуванням/фактом та занадто покладається на синтетичні тести.

---

## 3. ЯКІ ФАЙЛИ/КОМПОНЕНТИ ЗМІНЕНО
- Код проєкту, БД (`data/creator-os-db.json`), `data/backups/pre_correction_backup/` та `data/media/render_1796297313613.mp4`: **не змінювалися**.
- Створено новий незалежний бекап: `/app/applet/data/backups/stage0_diag_backup_2026-12-04T20-04-39Z/`.
- Створено цей файл звіту.

---

## 4. ЩО САМЕ ЗМІНЕНО І НАВІЩО
- Знято безпечну копію поточної БД, історії аудитів, лістингу `data/media/` та конфігураційних файлів у `stage0_diag_backup_2026-12-04T20-04-39Z/` без перезапису `pre_correction_backup/`, щоб гарантувати точку відкату перед будь-якими правками Етапів 1–9.
- Сформовано повну доказову інвентаризацію сховища у вигляді окремого документа.

---

## 5. ТЕСТИ, ЯКІ ВИКОНАНО
1. Read-only розбір `data/creator-os-db.json` (проєкти, артефакти, 35 `mediaFiles`, 18 `jobs`, 5 `logs`) та `data/system-audit-reports.json`.
2. Виклик `scanStorageIntegrityAndRecovery({ fast: true })`.
3. Пошук файлів `med_*` та копій БД по файловій системі контейнера, перевірка `df -h` і `mount`.
4. Перевірка бекапів `pre_correction_backup` та `stage0_diag_backup_2026-12-04T20-04-39Z`.
5. Перевірка `render_1796297313613.mp4` через `ffprobe` та `sha256sum`.

---

## 6. ДОКАЗИ РЕЗУЛЬТАТІВ
- **Робоча директорія та монтування:** `cwd = /app/applet`, корінь `/` на `overlay (rw,mode=755)`.
- **Бекап Етапу 0 (`data/backups/stage0_diag_backup_2026-12-04T20-04-39Z/`):** містить `creator-os-db.json` (`352 621` B, валідний JSON: `projects: 1`, `mediaFiles: 35`), `system-audit-reports.json` (`503 135` B), `media-dir-listing.txt` (`173` B), `metadata.json` (`292` B), `package.json` (`943` B), `.env.example`.
- **Фізичний файл `render_1796297313613.mp4`:** `4 194 352` B, `sha256: 23635278fda66b32cbef12310cda3da5351484a0eb00791bcd32ea82e9ddb309`, `ffprobe` → `moov atom not found / Invalid data found when processing input`.
- **Логи квот у БД:** `log_fdcf4661-d` (`scene_6_voice`) та `log_6ddc292b-8` (`scene_7_voice`) містять HTTP `429 RESOURCE_EXHAUSTED` для `gemini-3.8-flash-lite-tts` (`limit: 3`, `retryDelay: 42s`).
- **Аудити:** останній збережений у файлі — `audit_2026-12-04T09-31-17-465Z_25b910` (11 пунктів).

---

## 7. ЩО ПРОЙШЛО / ЩО НЕ ПРОЙШЛО
- `PASS` — Read-only діагностика шляхів, `cwd`, прав доступу та пошуку по ФС.
- `PASS` — Створення та перевірка читабельності незалежного бекапу `stage0_diag_backup_2026-12-04T20-04-39Z`.
- `PASS` — Повна класифікація 35 записів БД (`35/35 MISSING_CONFIRMED`) та 1 файлу на диску (`PRESENT_BUT_UNREGISTERED`).
- `FAIL` — Валідність єдиного фізичного файлу `render_1796297313613.mp4` (`moov atom not found`).
- `FAIL` — Наявність фізичних медіафайлів та повнота Voice/Visual артефактів реального проєкту `proj_b614e3d9`.

---

## 8. РИЗИКИ ТА НЕВИРІШЕНІ ПИТАННЯ
- **Ризик середовища:** `/app/applet/data/media` перебуває в ефемерному контейнерному `overlay`, а не на окремому persistent volume — при перестворенні контейнера бінарні файли можуть зникати, якщо середовище не зберігає `data/media`.
- **Залежність даних:** 35 оригінальних файлів безповоротно відсутні на диску та в бекапі (відновити зі старого носія неможливо; збережені лише проєкт `proj_b614e3d9`, сценарій `story_lab` із 10 версіями та субтитри `subtitle_studio`).
- **Рішення щодо залишків:** 26 неприв'язаних записів у `mediaFiles` та пошкоджений `render_1796297313613.mp4` потребують вашого вибору між збереженням статусу та безпечним очищенням.

---

## 9. ЧИ ПОТРІБНЕ ПІДТВЕРДЖЕННЯ КОРИСТУВАЧА
**Так — зупинка після Етапу 0.** Потрібне ваше підтвердження перед переходом до **Етапу 1** та вибір політики щодо залишків:
- **Варіант A (безпечний за замовчуванням):** Залишити всі записи в БД і лише чесно позначити 35 записів як `MISSING_CONFIRMED`, а `render_1796297313613.mp4` залишити на місці зі статусом `PRESENT_BUT_UNREGISTERED` (пошкоджений).
- **Варіант B (часткове прибирання):** Видалити пошкоджений неприв'язаний файл `render_1796297313613.mp4` (`4 MiB`) та/або архівувати/очистити 26 неприв'язаних записів `mediaFiles`, зберігши 9 посилань у версіях артефактів `proj_b614e3d9`.

---

## 10. НАСТУПНИЙ РЕКОМЕНДОВАНИЙ КРОК
Після вашого підтвердження перейти до **ЕТАПУ 1 (Media Storage та цілісність даних)** за затвердженим порядком Етапів 1–9:
1. **ЕТАП 1** — єдина конфігурація шляхів, атомарний запис (`tmp` → `rename` → size/sha256 check → DB commit), чесне маркування `MISSING_CONFIRMED`, виправлення `projectCount` у `listStorageBackups()`, read-only DB-vs-disk перевірка на старті.
2. **ЕТАП 2** — чесний readiness провайдерів (9 полів), прибирання тихого placeholder-fallback у Visual Studio, пооперандний real test (LLM/TTS/Image/STT/Audio), `UNKNOWN` для невідомих квот.
3. **ЕТАП 3** — черга Voice Studio з обробкою HTTP 429 (`Retry-After`/`retryDelay`), станами кожної сцени, `ffprobe`-перевіркою, забороною `APPROVED` при неповних сценах.
4. **ЕТАП 4** — персистентний `inputPayload` (без секретів), `idempotencyKey`, чесний `INTERRUPTED/NOT_RESUMABLE` для старих jobs.
5. **ЕТАП 5** — глобальна валідація артефактів і атомарне затвердження/передача між модулями.
6. **ЕТАП 6** — pre-render gate AI Producer, розділення timeline і FFmpeg, `ffprobe`-верифікація MP4 перед `Completed`.
7. **ЕТАП 7** — Visual Studio: унікальні промпти, прив'язка до сцен Story Lab, чесний `BLOCKED` без image-провайдера.
8. **ЕТАП 8** — повна AI-атрибуція нових версій (`UNKNOWN` для історичних), санітизація секретів у логах/payload.
9. **ЕТАП 9** — доказовий аудит із розділенням рівнів (`STATIC_CHECK` ... `END_TO_END_TEST`), перевіркою реального/контрольного проєкту та регресійними тестами.
