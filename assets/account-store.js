let connection;
const databaseName = 'touxianta-account-shelves-v1';
const storeName = 'accounts';

function database() {
  if (!connection) {
    connection = new Promise((resolve, reject) => {
      const request = indexedDB.open(databaseName, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(storeName);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }).catch(error => {
      connection = null;
      throw error;
    });
  }
  return connection;
}

function initialRecord() {
  return { shelf: null, remoteEntries: {}, cursor: 0, pending: [], conflicts: [], importStatus: 'pending' };
}

async function withAccount(accountId, mutate) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName, mutate ? 'readwrite' : 'readonly');
    const store = transaction.objectStore(storeName);
    let result;
    let error;
    const request = store.get(accountId);
    request.onsuccess = () => {
      try {
        result = request.result ?? initialRecord();
        if (mutate) {
          result = mutate(result);
          if (result === null) store.delete(accountId);
          else store.put(result, accountId);
        }
      } catch (exception) {
        error = exception;
        transaction.abort();
      }
    };
    transaction.oncomplete = () => resolve(result);
    transaction.onabort = () => reject(error ?? transaction.error ?? Error('account_storage_unavailable'));
    transaction.onerror = () => reject(transaction.error);
  });
}

export const readAccountShelf = accountId => withAccount(accountId);
export const mutateAccountShelf = (accountId, update) => withAccount(accountId, update);
export const removeAccountShelf = accountId => withAccount(accountId, () => null);
