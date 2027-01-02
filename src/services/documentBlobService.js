import fs from 'fs';
import { prisma } from '../config/db.js';

/**
 * Persists a document's binary bytes in MySQL (`document_blobs`) as a fallback
 * when ephemeral container disk storage is wiped on redeploy.
 */
export async function saveDocumentBlob(documentId, filePathOrBuffer) {
  const docId = Number(documentId);
  if (!Number.isInteger(docId) || docId <= 0 || !filePathOrBuffer) return null;

  let buffer = null;
  if (Buffer.isBuffer(filePathOrBuffer)) {
    buffer = filePathOrBuffer;
  } else if (typeof filePathOrBuffer === 'string' && fs.existsSync(filePathOrBuffer)) {
    buffer = fs.readFileSync(filePathOrBuffer);
  }

  if (!buffer || buffer.length === 0) return null;

  try {
    return await prisma.documentBlob.upsert({
      where: { documentId: docId },
      update: { fileData: buffer },
      create: { documentId: docId, fileData: buffer },
    });
  } catch (err) {
    console.warn(`[documentBlobService] Failed to save blob for document #${docId}:`, err?.message);
    return null;
  }
}

/**
 * Retrieves a document's stored binary Buffer from `document_blobs`, or null if unavailable.
 */
export async function getDocumentBlob(documentId) {
  const docId = Number(documentId);
  if (!Number.isInteger(docId) || docId <= 0) return null;

  try {
    const row = await prisma.documentBlob.findUnique({
      where: { documentId: docId },
      select: { fileData: true },
    });
    if (!row?.fileData) return null;
    return Buffer.isBuffer(row.fileData) ? row.fileData : Buffer.from(row.fileData);
  } catch (err) {
    console.warn(`[documentBlobService] Failed to read blob for document #${docId}:`, err?.message);
    return null;
  }
}
