import 'server-only';
import { createHash } from 'node:crypto';
import { adminAuth, adminDb, FieldValue } from '@/lib/firebase-admin';
import { getLatestAuthorizedInvoice, getPreapproval, hasConfirmedLatestInvoice, matchesPlan } from '@/lib/mercadopago-server';
import { FREE_LIMITS } from '@/lib/planos';
import { chaveBase } from '@/lib/categorias';
export { hasValidWebhookSignature } from '@/lib/webhook-signature';

export type VerifiedUser = { uid: string; email?: string; emailVerified?: boolean; name?: string; authTime?: number };
export type Subscription = {
  status: string;
  plan: string;
  preapprovalId?: string;
  checkoutUrl?: string;
  providerVersion?: number;
  updatedAt?: string;
};

export class InvalidFirebaseTokenError extends Error {}

export async function verifyFirebaseIdToken(token: string): Promise<VerifiedUser> {
  try {
    const claims = await adminAuth().verifyIdToken(token, true);
    return { uid: claims.uid, email: claims.email, emailVerified: claims.email_verified === true, name: claims.name, authTime: claims.auth_time };
  } catch {
    throw new InvalidFirebaseTokenError('Token Firebase inválido ou expirado.');
  }
}

const subscriptionRef = (uid: string) => adminDb().doc(`users/${uid}/assinatura/status`);

export async function readSubscription(uid: string): Promise<Subscription | null> {
  const snapshot = await subscriptionRef(uid).get();
  if (!snapshot.exists) return null;
  const data = snapshot.data() ?? {};
  return {
    status: typeof data.status === 'string' ? data.status : 'free',
    plan: typeof data.plan === 'string' ? data.plan : 'free',
    preapprovalId: typeof data.preapprovalId === 'string' ? data.preapprovalId : undefined,
    checkoutUrl: typeof data.checkoutUrl === 'string' ? data.checkoutUrl : undefined,
    providerVersion: typeof data.providerVersion === 'number' ? data.providerVersion : undefined,
    updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : undefined,
  };
}

export type BillingStage = <T>(name: string, operation: () => Promise<T>) => Promise<T>;

/** A server-only allowlist for accounts granted complimentary Premium access. */
export function isComplimentaryPremiumUser(user?: Pick<VerifiedUser, 'email' | 'emailVerified'>): boolean {
  if (!user?.email || user.emailVerified !== true) return false;
  const allowed = (process.env.PROV_PREMIUM_FREE_EMAILS ?? '').split(',').map((email) => email.trim().toLowerCase()).filter(Boolean);
  return allowed.includes(user.email.trim().toLowerCase());
}

/** Reuses the application's single authoritative Premium entitlement check. */
export async function confirmarAcessoPremium(uid: string, etapa: BillingStage = (_name, operation) => operation(), user?: VerifiedUser): Promise<boolean> {
  if (isComplimentaryPremiumUser(user)) return true;
  const assinatura = await etapa('firestore_read_subscription', () => readSubscription(uid));
  if (!assinatura?.preapprovalId) return false;
  const remote = await etapa('mercadopago_read_preapproval', () => getPreapproval(assinatura.preapprovalId!));
  if (remote.id !== assinatura.preapprovalId || remote.external_reference !== uid || !matchesPlan(remote, assinatura.plan)) return false;
  if (remote.status !== 'authorized') {
    await etapa('firestore_update_subscription_status', () => writeSubscription(uid, { ...assinatura, status: remote.status ?? 'unknown', providerVersion: remote.version }));
    return false;
  }
  const latestInvoice = await etapa('mercadopago_read_authorized_payment', () => getLatestAuthorizedInvoice(assinatura.preapprovalId!));
  if (!hasConfirmedLatestInvoice(latestInvoice)) return false;
  if (assinatura.status !== remote.status || assinatura.providerVersion !== remote.version) {
    await etapa('firestore_confirm_subscription', () => writeSubscription(uid, { ...assinatura, status: remote.status!, providerVersion: remote.version }));
  }
  return true;
}

export class FreePlanLimitError extends Error {
  readonly code = 'FREE_PLAN_LIMIT_REACHED';
  constructor(message = 'Limite do plano Free atingido.') { super(message); this.name = 'FreePlanLimitError'; }
}

const LIMITED_COLLECTIONS = {
  cards: { collection: 'cartoes' },
  debts: { collection: 'dividas' },
  fixedAccounts: { collection: 'fixas' },
  bankAccounts: { collection: 'contas' },
} as const;

/** Count existing records and serialize Free creates through a per-user lock document. */
export async function createLimitedResource(uid: string, resource: keyof typeof LIMITED_COLLECTIONS, fields: Record<string, unknown>, premium: boolean): Promise<string> {
  const db = adminDb();
  const config = LIMITED_COLLECTIONS[resource];
  const limit = FREE_LIMITS[resource];
  const collection = db.collection(`users/${uid}/${config.collection}`);
  const ref = collection.doc();
  if (premium) {
    await ref.create(fields);
    return ref.id;
  }

  const lock = db.doc(`users/${uid}/planLocks/${resource}`);
  await db.runTransaction(async (transaction) => {
    const [lockSnapshot, records] = await Promise.all([transaction.get(lock), transaction.get(collection)]);
    const activeCount = resource === 'bankAccounts'
      ? records.docs.filter((record) => record.get('arquivada') !== true).length
      : records.size;
    if (activeCount >= limit) throw new FreePlanLimitError();
    transaction.set(lock, { revision: Number(lockSnapshot.get('revision') ?? 0) + 1, updatedAt: new Date().toISOString() });
    transaction.create(ref, fields);
  });
  return ref.id;
}

export async function writeSubscription(uid: string, subscription: Subscription): Promise<void> {
  const ref = subscriptionRef(uid);
  await adminDb().runTransaction(async (transaction) => {
    const current = await transaction.get(ref);
    const currentVersion = current.get('providerVersion');
    if (typeof subscription.providerVersion === 'number' && typeof currentVersion === 'number' && subscription.providerVersion < currentVersion) return;
    transaction.set(ref, {
      status: subscription.status,
      plan: subscription.plan,
      ...(subscription.preapprovalId ? { preapprovalId: subscription.preapprovalId } : {}),
      ...(subscription.checkoutUrl ? { checkoutUrl: subscription.checkoutUrl } : {}),
      ...(typeof subscription.providerVersion === 'number' ? { providerVersion: subscription.providerVersion } : {}),
      updatedAt: new Date().toISOString(),
    }, { merge: true });
  });
}

export async function reserveSubscriptionCheckout(uid: string, plan: string, attemptId: string) {
  const db = adminDb();
  const ref = subscriptionRef(uid);
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    const current = snapshot.data() ?? {};
    if (current.status === 'authorized') return { kind: 'active' as const };
    if (current.status === 'pending' && typeof current.preapprovalId === 'string' && typeof current.checkoutUrl === 'string' && current.plan === plan) {
      return { kind: 'existing' as const, preapprovalId: current.preapprovalId, checkoutUrl: current.checkoutUrl };
    }
    const startedAt = typeof current.checkoutStartedAt === 'number' ? current.checkoutStartedAt : 0;
    if (current.status === 'creating' && Date.now() - startedAt < 120_000) return { kind: 'busy' as const };
    transaction.set(ref, { status: 'creating', plan, checkoutAttemptId: attemptId, checkoutStartedAt: Date.now(), updatedAt: new Date().toISOString() }, { merge: true });
    return { kind: 'reserved' as const };
  });
}

export async function finishSubscriptionCheckout(uid: string, attemptId: string, subscription: Subscription): Promise<boolean> {
  const db = adminDb();
  const ref = subscriptionRef(uid);
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (snapshot.get('checkoutAttemptId') !== attemptId) return false;
    transaction.set(ref, {
      status: subscription.status,
      plan: subscription.plan,
      preapprovalId: subscription.preapprovalId,
      checkoutUrl: subscription.checkoutUrl,
      updatedAt: new Date().toISOString(),
      checkoutAttemptId: FieldValue.delete(),
      checkoutStartedAt: FieldValue.delete(),
    }, { merge: true });
    return true;
  });
}

export async function releaseSubscriptionCheckout(uid: string, attemptId: string): Promise<void> {
  const ref = subscriptionRef(uid);
  await adminDb().runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (snapshot.get('checkoutAttemptId') !== attemptId) return;
    transaction.set(ref, {
      status: 'free', plan: 'free', updatedAt: new Date().toISOString(),
      checkoutAttemptId: FieldValue.delete(), checkoutStartedAt: FieldValue.delete(),
    }, { merge: true });
  });
}

export async function recordSubscriptionWebhookEvent(input: {
  uid: string; preapprovalId: string; plan: string; status: string;
  providerVersion?: number; type: string; requestId: string; resourceId: string;
  paymentStatus?: string;
}): Promise<'applied' | 'duplicate' | 'ignored'> {
  const db = adminDb();
  const hash = createHash('sha256').update(`${input.type}:${input.requestId}`).digest('hex');
  const ref = subscriptionRef(input.uid);
  const eventRef = db.doc(`users/${input.uid}/assinatura/eventos/${hash}`);
  return db.runTransaction(async (transaction) => {
    const [event, subscription] = await Promise.all([transaction.get(eventRef), transaction.get(ref)]);
    if (event.exists) return 'duplicate';
    const current = subscription.data() ?? {};
    const sameContract = current.preapprovalId === input.preapprovalId && current.plan === input.plan;
    // Do not recreate personal event documents after an account has been deleted
    // or when a provider notification no longer matches the saved contract.
    if (!sameContract) return 'ignored';
    const currentVersion = current.providerVersion;
    const olderProviderState = typeof input.providerVersion === 'number' && typeof currentVersion === 'number' && input.providerVersion < currentVersion;
    const applied = !olderProviderState;
    transaction.create(eventRef, {
      type: input.type,
      resourceId: input.resourceId,
      preapprovalId: input.preapprovalId,
      receivedAt: FieldValue.serverTimestamp(),
      result: applied ? 'applied' : 'ignored',
      ...(input.paymentStatus ? { paymentStatus: input.paymentStatus } : {}),
    });
    if (applied) {
      transaction.set(ref, {
        status: input.status,
        plan: input.plan,
        preapprovalId: input.preapprovalId,
        ...(typeof input.providerVersion === 'number' ? { providerVersion: input.providerVersion } : {}),
        updatedAt: new Date().toISOString(),
      }, { merge: true });
    }
    return applied ? 'applied' : 'ignored';
  });
}

export type FirestorePlainDocument = { id: string; fields: Record<string, unknown> };

export async function getFirestoreDocument(path: string): Promise<Record<string, unknown> | null> {
  const snapshot = await adminDb().doc(path).get();
  return snapshot.exists ? snapshot.data() ?? {} : null;
}

export async function listFirestoreCollection(path: string): Promise<FirestorePlainDocument[]> {
  const snapshot = await adminDb().collection(path).get();
  return snapshot.docs.map((document) => ({ id: document.id, fields: document.data() }));
}

export async function commitFirestoreDocuments(writes: { path: string; fields: Record<string, unknown>; createOnly?: boolean }[]): Promise<void> {
  const db = adminDb();
  const chunkSize = 400;
  const isAlreadyExists = (error: unknown) => {
    const code = (error as { code?: number | string } | null)?.code;
    return code === 6 || code === 'already-exists';
  };

  for (let offset = 0; offset < writes.length; offset += chunkSize) {
    let pending = writes.slice(offset, offset + chunkSize);
    // A create-only collision can happen if two imports of the same file race.
    // Re-read and retry just the documents that are still missing.
    for (let attempt = 0; pending.length > 0 && attempt < 3; attempt++) {
      const batch = db.batch();
      for (const { path, fields, createOnly } of pending) {
        const ref = db.doc(path);
        if (createOnly) batch.create(ref, fields);
        else batch.set(ref, fields, { merge: true });
      }
      try {
        await batch.commit();
        pending = [];
      } catch (error) {
        if (!pending.every((write) => write.createOnly) || !isAlreadyExists(error) || attempt === 2) {
          throw new Error('Não foi possível salvar os dados no Firestore.');
        }
        const snapshots = await Promise.all(pending.map(({ path }) => db.doc(path).get()));
        pending = pending.filter((_, index) => !snapshots[index].exists);
      }
    }
  }
}

export type CsvTransactionAction = 'ignorar' | 'pagamento' | 'adiantamento' | 'despesa';
export class CsvTransactionActionError extends Error {
  constructor(readonly status: number, message: string) { super(message); this.name = 'CsvTransactionActionError'; }
}

/** Corrige um lançamento importado, recalcula a fatura e grava a regra para futuros CSVs. */
export async function aplicarAcaoLancamentoCsv(uid: string, cartaoId: string, ym: string, itemId: string, action: CsvTransactionAction) {
  const db = adminDb();
  const invoiceRef = db.doc(`users/${uid}/cartoes/${cartaoId}/faturas/${ym}`);
  const itemsRef = invoiceRef.collection('itens');
  const itemRef = itemsRef.doc(itemId);
  const itemSnapshot = await itemRef.get();
  if (!itemSnapshot.exists) throw new CsvTransactionActionError(404, 'Lançamento não encontrado.');
  const original = itemSnapshot.data() ?? {};
  if (original.programado === true || typeof original.valor !== 'number' || typeof original.descricao !== 'string') {
    throw new CsvTransactionActionError(400, 'Este lançamento não pode ser editado por esta opção.');
  }
  const chave = chaveBase(original.descricao);
  if (!chave || chave.length > 200) throw new CsvTransactionActionError(400, 'Não foi possível criar uma regra para esta descrição.');
  const ruleId = createHash('sha256').update(chave).digest('hex');
  const ruleRef = db.doc(`users/${uid}/regrasImportacaoCsv/${ruleId}`);
  return db.runTransaction(async (transaction) => {
    const [invoice, current, savedItems] = await Promise.all([
      transaction.get(invoiceRef), transaction.get(itemRef), transaction.get(itemsRef),
    ]);
    if (!invoice.exists) throw new CsvTransactionActionError(404, 'Fatura não encontrada.');
    if (invoice.get('origem') !== 'csv') throw new CsvTransactionActionError(400, 'A edição está disponível apenas para faturas importadas de CSV.');
    if (!current.exists) throw new CsvTransactionActionError(404, 'Lançamento não encontrado.');
    const data = current.data() ?? {};
    const valor = Number(data.valor);
    const isAdiantamento = action === 'adiantamento';
    const updates: Record<string, unknown> = {
      valor: action === 'pagamento' || isAdiantamento ? -Math.abs(valor) : Math.abs(valor),
      adiantamentoFatura: isAdiantamento ? true : FieldValue.delete(),
    };
    if (action === 'ignorar') updates.ignorado = true;
    else updates.ignorado = FieldValue.delete();
    const total = savedItems.docs.reduce((sum, document) => {
      const fields = document.id === itemId ? { ...data, ...updates, ignorado: action === 'ignorar' } : document.data();
      const amount = Number(fields.valor);
      if (fields.programado === true || fields.ignorado === true) return sum;
      if (amount > 0) return sum + amount;
      return fields.adiantamentoFatura === true ? sum + amount : sum;
    }, 0);
    const totalDeclarado = typeof invoice.get('totalDeclaradoCsv') === 'number';
    const totalFinal = totalDeclarado
      ? Number(invoice.get('valor'))
      : Math.round((total + Number.EPSILON) * 100) / 100;
    transaction.set(current.ref, updates, { merge: true });
    transaction.set(ruleRef, { chave, acao: action, atualizadoEm: new Date().toISOString() });
    transaction.set(invoiceRef, { valor: totalFinal, atualizadaEm: new Date().toISOString() }, { merge: true });
    return { total: totalFinal, totalDeclarado };
  });
}

