import type { OutgoingMessage } from '@/shared/types';

const DATABASE = 'cloudcli-outgoing-messages';
async function database(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return null;
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => { request.result.createObjectStore('pending', { keyPath: 'id' }); };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Cannot open pending-message storage'));
  });
}

/** Outbox retains blobs outside the disposable history-cache budget until the send is confirmed. */
export async function persistOutgoingMessage(job: OutgoingMessage): Promise<void> {
  const db = await database();
  if (!db) return;
  try { await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('pending', 'readwrite'); tx.objectStore('pending').put(job);
    tx.oncomplete = () => resolve(); tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('Cannot retain pending message'));
  }); } finally { db.close(); }
}

/** Restores only the signed-in account's pending submissions, including their original attachment blobs. */
export async function readOutgoingMessages(account: string): Promise<OutgoingMessage[]> {
  const db = await database(); if (!db) return [];
  try { return await new Promise((resolve, reject) => {
    const request = db.transaction('pending').objectStore('pending').getAll();
    request.onsuccess = () => resolve((request.result as OutgoingMessage[]).filter(job => job.account === account));
    request.onerror = () => reject(request.error);
  }); } finally { db.close(); }
}

/** Removes a submission only after an authoritative ACK; history remains owned by the session store. */
export async function removeOutgoingMessage(id: string): Promise<void> {
  const db = await database(); if (!db) return;
  try { await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('pending', 'readwrite'); tx.objectStore('pending').delete(id);
    tx.oncomplete = () => resolve(); tx.onabort = tx.onerror = () => reject(tx.error);
  }); } finally { db.close(); }
}
