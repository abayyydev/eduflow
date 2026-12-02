import fs from "fs/promises";
import path from "path";
import { randomUUID } from "crypto";
import { db } from "@/server/db";
import { sql } from "drizzle-orm";

const LOCAL_STORAGE_DIR =
  process.env.STORAGE_LOCAL_DIR ||
  (process.env.VERCEL ? "/tmp/submissions" : "./storage/submissions");

let hasEnsuredStoredFilesTable = false;

/**
 * Ensures the MySQL `stored_files` table exists so uploaded files persist
 * across ephemeral serverless environments (e.g. Vercel /tmp).
 */
async function ensureStoredFilesTable(): Promise<void> {
  if (hasEnsuredStoredFilesTable) return;
  try {
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS \`stored_files\` (
        \`file_object_key\` varchar(500) NOT NULL,
        \`original_filename\` varchar(255) NOT NULL,
        \`file_size\` int NOT NULL DEFAULT 0,
        \`mime_type\` varchar(120) DEFAULT NULL,
        \`file_data\` longblob NOT NULL,
        \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (\`file_object_key\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);
    hasEnsuredStoredFilesTable = true;
  } catch (err) {
    console.warn("Could not ensure stored_files table:", err);
  }
}

/**
 * Ensures the private storage directory exists.
 */
async function ensureStorageDir(): Promise<string> {
  const absolutePath = path.resolve(process.cwd(), LOCAL_STORAGE_DIR);
  try {
    await fs.mkdir(absolutePath, { recursive: true });
  } catch {
    // Already exists
  }
  return absolutePath;
}

export interface SaveFileResult {
  fileObjectKey: string;
  originalFilename: string;
  fileSize: number;
  mimeType: string;
}

/**
 * Saves an uploaded file to private server storage AND MySQL `stored_files`
 * so it remains downloadable across serverless restarts.
 */
export async function savePrivateFile(
  file: File,
  prefix: string = "sub"
): Promise<SaveFileResult> {
  const fileExtension = path.extname(file.name) || ".bin";
  const safeFilename = `${prefix}_${Date.now()}_${randomUUID()}${fileExtension}`;
  const mimeType = file.type || "application/octet-stream";

  const arrayBuffer = await file.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);

  let savedToDisk = false;
  try {
    const baseDir = await ensureStorageDir();
    const targetPath = path.join(baseDir, safeFilename);
    await fs.writeFile(targetPath, buffer);
    savedToDisk = true;
  } catch (diskErr) {
    console.warn("Disk write failed, relying on DB storage:", diskErr);
  }

  let savedToDb = false;
  try {
    await ensureStoredFilesTable();
    await db.execute(sql`
      INSERT INTO \`stored_files\` (
        \`file_object_key\`,
        \`original_filename\`,
        \`file_size\`,
        \`mime_type\`,
        \`file_data\`
      ) VALUES (
        ${safeFilename},
        ${file.name},
        ${file.size},
        ${mimeType},
        ${buffer}
      )
      ON DUPLICATE KEY UPDATE
        \`file_data\` = VALUES(\`file_data\`),
        \`file_size\` = VALUES(\`file_size\`),
        \`mime_type\` = VALUES(\`mime_type\`)
    `);
    savedToDb = true;
  } catch (dbErr) {
    console.error("Failed to persist file to DB:", dbErr);
  }

  if (!savedToDisk && !savedToDb) {
    throw new Error("Gagal menyimpan berkas ke penyimpanan server maupun database.");
  }

  return {
    fileObjectKey: safeFilename,
    originalFilename: file.name,
    fileSize: file.size,
    mimeType,
  };
}

/**
 * Reads a private file from disk storage, falling back to MySQL `stored_files`.
 */
export async function readPrivateFile(
  fileObjectKey: string
): Promise<{ buffer: Buffer; path: string }> {
  const sanitizedKey = path.basename(fileObjectKey); // prevent directory traversal
  const baseDir = await ensureStorageDir();
  const filePath = path.join(baseDir, sanitizedKey);

  try {
    const buffer = await fs.readFile(filePath);
    return { buffer, path: filePath };
  } catch {
    // Fallback to database storage (essential for serverless environments like Vercel)
  }

  await ensureStoredFilesTable();
  const [rows] = (await db.execute(sql`
    SELECT \`file_data\`
    FROM \`stored_files\`
    WHERE \`file_object_key\` = ${sanitizedKey}
    LIMIT 1
  `)) as unknown as [Array<{ file_data: Buffer | Uint8Array | string }>, unknown];

  const row = Array.isArray(rows) ? rows[0] : undefined;
  if (!row || !row.file_data) {
    throw new Error(`FILE_NOT_FOUND: ${sanitizedKey}`);
  }

  const buffer = Buffer.isBuffer(row.file_data)
    ? row.file_data
    : Buffer.from(row.file_data);

  return { buffer, path: filePath };
}
