import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  computeFileSha256,
  getMediaRoot,
  getStorageConfigDiagnostic,
  loadDb,
  resetDbCache,
  resolveSafeMediaPath,
  resolveTempMediaPath,
  runReadOnlyStorageDiscrepancyCheck,
  saveDb,
  saveMediaBuffer,
  saveMediaFileFromTemp,
} from './storage';
import {
  createStorageBackup,
  listStorageBackups,
  restoreStorageBackup,
  scanStorageIntegrityAndRecovery,
} from './storageRecovery';
import { executeSafeMediaCleanup, scanMediaStorageCleanup } from './storageCleanup';

function setupIsolatedDataRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creatoros-storage-test-'));
  process.env.CREATOR_OS_DATA_ROOT = dir;
  resetDbCache();
  return dir;
}

function teardownIsolatedDataRoot(dir: string): void {
  resetDbCache();
  delete process.env.CREATOR_OS_DATA_ROOT;
  fs.rmSync(dir, { recursive: true, force: true });
}

test('Stage 1: atomic saveMediaBuffer & saveMediaFileFromTemp verify SHA-256, reject 0-byte, and survive DB reload', async () => {
  const tmpRoot = setupIsolatedDataRoot();
  try {
    const diag = getStorageConfigDiagnostic();
    assert.equal(diag.dataRoot, tmpRoot);
    assert.equal(diag.mediaRoot, path.join(tmpRoot, 'media'));
    assert.equal(diag.writable, true);

    // Reject empty buffer without leaving DB or disk entries
    assert.throws(() => {
      saveMediaBuffer({
        projectId: 'proj_test',
        kind: 'image',
        originalName: 'empty.png',
        mimeType: 'image/png',
        buffer: Buffer.alloc(0),
      });
    });
    assert.equal(loadDb().mediaFiles.length, 0);

    // Valid PNG buffer with real PNG signature
    const pngPayload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03, 0x04]);
    const saved = saveMediaBuffer({
      projectId: 'proj_lighthouse_mystery',
      kind: 'image',
      originalName: 'scene_1.png',
      mimeType: 'image/png',
      buffer: pngPayload,
    });
    assert.ok(saved.sha256 && saved.sha256.length === 64);
    assert.equal(saved.sizeBytes, pngPayload.length);
    const savedDiskPath = resolveSafeMediaPath(saved.filename);
    assert.equal(fs.existsSync(savedDiskPath), true);
    assert.equal(computeFileSha256(savedDiskPath), saved.sha256);

    // Temp file staged outside data/media moves cleanly into data/media
    const wavHeader = Buffer.from([
      0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20,
    ]);
    const tempWav = resolveTempMediaPath('staged_voice.wav');
    fs.writeFileSync(tempWav, wavHeader);
    const moved = saveMediaFileFromTemp({
      tempFilePath: tempWav,
      projectId: 'proj_lighthouse_mystery',
      kind: 'audio',
      originalName: 'voice_scene_1.wav',
      mimeType: 'audio/wav',
      durationSec: 2.5,
    });
    assert.equal(fs.existsSync(tempWav), false);
    assert.equal(fs.existsSync(resolveSafeMediaPath(moved.filename)), true);
    assert.equal(moved.sizeBytes, wavHeader.length);

    // Reload DB cache (simulating process restart) -> both files still valid
    resetDbCache();
    const scanAfterRestart = await scanStorageIntegrityAndRecovery({ fast: true });
    assert.equal(scanAfterRestart.totalDbMediaRecords, 2);
    assert.equal(scanAfterRestart.validFilesOnDisk, 2);
    assert.equal(scanAfterRestart.missingFilesCount, 0);
    assert.equal(scanAfterRestart.corruptedFilesOnDisk, 0);
    assert.equal(scanAfterRestart.records.every((r) => r.hashMatched === true), true);

    // Tamper one file on disk -> scanner flags hash mismatch as corrupted_file without mutating project
    const backup = createStorageBackup('stage1_test');
    assert.equal(backup.mediaFilesSnapshotted, 2);
    fs.writeFileSync(savedDiskPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xff]));
    const corruptedScan = await scanStorageIntegrityAndRecovery({ fast: true });
    assert.equal(corruptedScan.corruptedFilesOnDisk, 1);

    // Remove the file completely and add an unregistered file -> read-only check reports both
    fs.unlinkSync(savedDiskPath);
    fs.writeFileSync(path.join(getMediaRoot(), 'render_partial_stray.mp4'), Buffer.from('bad'));
    const discrepancy = runReadOnlyStorageDiscrepancyCheck();
    assert.deepEqual(discrepancy.missingMediaIds, [saved.id]);
    assert.deepEqual(discrepancy.unregisteredDiskFiles, ['render_partial_stray.mp4']);

    // Cleanup scan detects stray file, requires confirmed cleanup
    const cleanupScan = scanMediaStorageCleanup();
    assert.equal(cleanupScan.unreferencedFiles.length, 1);
    assert.equal(cleanupScan.unreferencedFiles[0].category, 'temp_artifact');
    const cleaned = executeSafeMediaCleanup(['render_partial_stray.mp4', saved.filename]);
    assert.deepEqual(cleaned.deleted, ['render_partial_stray.mp4']);

    // Restore from backup brings back deleted media file cleanly
    const restored = restoreStorageBackup(backup.id);
    assert.equal(restored.restoredMediaFilesCount, 1);
    assert.equal(fs.existsSync(savedDiskPath), true);

    // Legacy backup without backup-meta.json still reports accurate projectCount
    const legacyDir = path.join(tmpRoot, 'backups', 'legacy_no_meta');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacyDir, 'creator-os-db.json'),
      JSON.stringify({ projects: [{ id: 'p1' }, { id: 'p2' }], artifacts: [], mediaFiles: [] }),
      'utf-8'
    );
    const listed = listStorageBackups();
    const legacyEntry = listed.find((b) => b.id === 'legacy_no_meta');
    assert.ok(legacyEntry);
    assert.equal(legacyEntry.projectCount, 2);
  } finally {
    teardownIsolatedDataRoot(tmpRoot);
  }
});
