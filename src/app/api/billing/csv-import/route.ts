import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { MercadoPagoTimeoutError } from '@/lib/mercadopago-server';
import { canUseFeature } from '@/lib/planos';
import { distribuirParcelamentos, redirecionarFaturasPagas, somarMesesFatura } from '@/lib/csv/parcelamentos';
import { chaveBase } from '@/lib/categorias';
import { commitFirestoreDocuments, confirmarAcessoPremium, getFirestoreDocument, listFirestoreCollection, verifyFirebaseIdToken } from '@/lib/server-billing';

// A stalled dependency should not consume Vercel's five-minute function limit.
export const maxDuration = 60;

type ItemCsv = { data: string; descricao: string; parcela?: string; valor: number; adiantamentoFatura?: boolean; programado?: boolean; competenciaYm?: string; ignorado?: boolean };
function hash(texto: string): string {
  let h = 2166136261;
  for (let i = 0; i < texto.length; i++) { h ^= texto.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}
function identificar(itens: ItemCsv[]) {
  const vistos = new Map<string, number>();
  return itens.map((item) => {
    const base = `${item.programado ? 'P' : 'L'}|${item.data}|${item.descricao}|${item.valor.toFixed(2)}`;
    const n = (vistos.get(base) ?? 0) + 1;
    vistos.set(base, n);
    return { ...item, id: `${hash(base)}-${n}` };
  });
}
function totalFatura(itens: Record<string, unknown>[]) {
  const total = itens.filter((item) => item.programado !== true && item.ignorado !== true && typeof item.valor === 'number')
    .reduce((sum, item) => {
      const valor = Number(item.valor);
      if (valor > 0) return sum + valor;
      return item.adiantamentoFatura === true ? sum + valor : sum;
    }, 0);
  return Math.round((total + Number.EPSILON) * 100) / 100;
}

type Etapa = <T>(nome: string, operacao: () => Promise<T>) => Promise<T>;

export async function POST(request: Request) {
  const requestId = randomUUID();
  const requestStartedAt = Date.now();
  let currentStage = 'request_received';
  const etapa: Etapa = async (nome, operacao) => {
    currentStage = nome;
    const startedAt = Date.now();
    console.info('CSV import stage started', { requestId, stage: nome });
    try {
      const result = await operacao();
      console.info('CSV import stage completed', { requestId, stage: nome, durationMs: Date.now() - startedAt });
      return result;
    } catch (error) {
      console.error('CSV import stage failed', {
        requestId,
        stage: nome,
        durationMs: Date.now() - startedAt,
        errorName: error instanceof Error ? error.name : 'unknown',
      });
      throw error;
    }
  };
  try {
    const authorization = request.headers.get('authorization') ?? '';
    const idToken = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    if (!idToken) return NextResponse.json({ error: 'Faça login para continuar.' }, { status: 401 });
    let user;
    try { user = await etapa('firebase_verify_id_token', () => verifyFirebaseIdToken(idToken)); }
    catch { return NextResponse.json({ error: 'Sua sessão expirou. Entre novamente.' }, { status: 401 }); }
    const premium = await confirmarAcessoPremium(user.uid, etapa, user);
    if (!canUseFeature('csvImport', premium)) return NextResponse.json({ code: 'PREMIUM_REQUIRED', error: 'Esta funcionalidade é exclusiva do plano Premium.' }, { status: 403 });

    const body = await etapa('read_request_body', () => request.json().catch(() => ({}))) as { cartaoId?: unknown; ym?: unknown; items?: unknown; totalFatura?: unknown };
    if (typeof body.cartaoId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(body.cartaoId)) return NextResponse.json({ error: 'Cartão inválido.' }, { status: 400 });
    if (typeof body.ym !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(body.ym)) return NextResponse.json({ error: 'Mês de fatura inválido.' }, { status: 400 });
    if (body.totalFatura !== undefined && (typeof body.totalFatura !== 'number' || !Number.isFinite(body.totalFatura) || body.totalFatura < 0 || body.totalFatura > 10000000)) return NextResponse.json({ error: 'Total da fatura inválido.' }, { status: 400 });
    if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > 2000) return NextResponse.json({ error: 'Arquivo sem lançamentos ou com lançamentos demais.' }, { status: 400 });

    const items: ItemCsv[] = [];
    for (const raw of body.items) {
      if (!raw || typeof raw !== 'object') return NextResponse.json({ error: 'Lançamento inválido.' }, { status: 400 });
      const item = raw as Record<string, unknown>;
      if (typeof item.data !== 'string' || item.data.length > 20 || typeof item.descricao !== 'string' || !item.descricao.trim() || item.descricao.length > 300 || typeof item.valor !== 'number' || !Number.isFinite(item.valor) || Math.abs(item.valor) > 10000000 || (item.parcela !== undefined && (typeof item.parcela !== 'string' || item.parcela.length > 40)) || (item.programado !== undefined && typeof item.programado !== 'boolean')) {
        return NextResponse.json({ error: 'Um ou mais lançamentos têm dados inválidos.' }, { status: 400 });
      }
      items.push({ data: item.data, descricao: item.descricao.trim(), valor: item.valor, ...(typeof item.parcela === 'string' ? { parcela: item.parcela } : {}), ...(typeof item.programado === 'boolean' ? { programado: item.programado } : {}) });
    }

    const base = `users/${user.uid}/cartoes/${body.cartaoId}`;
    const card = await etapa('firestore_read_card', () => getFirestoreDocument(base));
    if (!card) return NextResponse.json({ error: 'Cartão não encontrado.' }, { status: 404 });
    const rules = await etapa('firestore_read_csv_rules', () => listFirestoreCollection(`users/${user.uid}/regrasImportacaoCsv`));
    const actions = new Map(rules.flatMap(({ fields }) => typeof fields.chave === 'string' && ['ignorar', 'pagamento', 'adiantamento', 'despesa'].includes(String(fields.acao))
      ? [[chaveBase(fields.chave), fields.acao as 'ignorar' | 'pagamento' | 'adiantamento' | 'despesa'] as const] : []));
    const applyRule = (item: ItemCsv): ItemCsv => {
      const action = actions.get(chaveBase(item.descricao));
      if (action === 'ignorar') return { ...item, ignorado: true, adiantamentoFatura: false };
      if (action === 'pagamento') return { ...item, valor: -Math.abs(item.valor), ignorado: false, adiantamentoFatura: false };
      if (action === 'adiantamento') return { ...item, valor: -Math.abs(item.valor), ignorado: false, adiantamentoFatura: true };
      if (action === 'despesa') return { ...item, valor: Math.abs(item.valor), ignorado: false, adiantamentoFatura: false };
      return item;
    };
    // IDs do mês importado são baseados no CSV original, para a regra de pagamento
    // não criar uma segunda linha quando o mesmo arquivo for importado novamente.
    const currentItems = identificar(items).map((item) => ({ ...applyRule(item), id: item.id }));
    const itemsWithRules = items.map(applyRule);
    let faturasPlanejadas;
    try { faturasPlanejadas = distribuirParcelamentos(itemsWithRules, body.ym); }
    catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : 'Não foi possível distribuir as parcelas.' }, { status: 400 }); }

    const invoicesPorYm = new Map<string, Record<string, unknown> | null>();
    const lerFatura = async (ym: string) => {
      if (invoicesPorYm.has(ym)) return invoicesPorYm.get(ym) ?? null;
      const invoice = await etapa('firestore_read_target_invoice', () => getFirestoreDocument(`${base}/faturas/${ym}`));
      invoicesPorYm.set(ym, invoice);
      return invoice;
    };
    await Promise.all(faturasPlanejadas.map((fatura) => lerFatura(fatura.ym)));
    const statusPorYm = () => {
      const statuses = new Map<string, string | undefined>();
      for (const [ym, invoice] of invoicesPorYm) statuses.set(ym, typeof invoice?.status === 'string' ? invoice.status : undefined);
      return statuses;
    };
    for (const fatura of faturasPlanejadas) {
      if (invoicesPorYm.get(fatura.ym)?.status !== 'Pago') continue;
      let encontrouDestino = false;
      for (let distancia = 1; distancia <= 240; distancia++) {
        const candidato = somarMesesFatura(fatura.ym, distancia);
        const invoice = await lerFatura(candidato);
        if (invoice?.status !== 'Pago') { encontrouDestino = true; break; }
      }
      if (!encontrouDestino) return NextResponse.json({ error: `Não foi possível encontrar uma fatura em aberto depois de ${fatura.ym} para receber os lançamentos.` }, { status: 409 });
    }
    const resultadoRedirecionamento = redirecionarFaturasPagas(faturasPlanejadas, statusPorYm());
    const destinos = await Promise.all(resultadoRedirecionamento.faturas.map(async (fatura) => ({
      ...fatura,
      path: `${base}/faturas/${fatura.ym}`,
      invoice: await lerFatura(fatura.ym),
    })));

    let novos = 0;
    let ignorados = 0;
    let totalAtual = 0;
    const futuras: { ym: string; quantidade: number }[] = [];
    const faturasAtualizadas: { ym: string; quantidade: number; valor: number }[] = [];
    for (const destino of destinos) {
      const itemsPath = `${destino.path}/itens`;
      const existing = await etapa('firestore_read_existing_items', () => listFirestoreCollection(itemsPath));
      const existingIds = new Set(existing.map((item) => item.id));
      const identified = destino.ym === body.ym
        ? currentItems
        : identificar(destino.itens);
      if (destino.ym === body.ym) {
        // Atualiza importações antigas nas quais uma linha da seção programada
        // havia sido salva como gasto atual, evitando duplicá-la ao reimportar.
        const jaMigrados = new Set<string>();
        const migracoes = [] as { path: string; fields: Record<string, unknown> }[];
        for (const item of currentItems.filter((lancamento) => lancamento.programado)) {
          if (existingIds.has(item.id)) continue;
          const anterior = existing.find(({ id, fields }) => !jaMigrados.has(id)
            && fields.programado !== true && fields.data === item.data && fields.descricao === item.descricao
            && typeof fields.valor === 'number' && Math.abs(Number(fields.valor) - item.valor) < 0.005);
          if (!anterior) continue;
          jaMigrados.add(anterior.id);
          existingIds.add(item.id);
          migracoes.push({ path: `${itemsPath}/${anterior.id}`, fields: { programado: true } });
        }
        if (migracoes.length) await etapa('firestore_migrate_scheduled_items', () => commitFirestoreDocuments(migracoes));
      }
      const newItems = identified.filter((item) => !existingIds.has(item.id));
      novos += newItems.length;
      ignorados += identified.length - newItems.length;
      await etapa('firestore_write_items', () => commitFirestoreDocuments(newItems.map(({ id, ...fields }) => ({ path: `${itemsPath}/${id}`, fields: fields as Record<string, unknown>, createOnly: true }))));
      // Soma a coleção efetivamente persistida para manter totais corretos em reimportações.
      const persistedItems = await etapa('firestore_read_saved_items', () => listFirestoreCollection(itemsPath));
      const totalCalculado = totalFatura(persistedItems.map((item) => item.fields));
      const totalDeclarado = destino.ym === body.ym && typeof body.totalFatura === 'number'
        ? body.totalFatura
        : destino.ym === body.ym && typeof destino.invoice?.totalDeclaradoCsv === 'number'
          ? destino.invoice.totalDeclaradoCsv
          : undefined;
      const total = totalDeclarado ?? totalCalculado;
      faturasAtualizadas.push({ ym: destino.ym, quantidade: newItems.length, valor: total });
      if (destino.ym === body.ym) totalAtual = total;
      else futuras.push({ ym: destino.ym, quantidade: newItems.length });
      await etapa('firestore_write_invoice_total', () => commitFirestoreDocuments([{
        path: destino.path,
        fields: { valor: total, ...(totalDeclarado !== undefined ? { totalDeclaradoCsv: totalDeclarado } : {}), status: destino.invoice?.status ?? 'Pendente', origem: 'csv', atualizadaEm: new Date().toISOString() },
      }]));
    }
    return NextResponse.json({ novos, ignorados, total: totalAtual, futuras: futuras.filter((fatura) => fatura.quantidade > 0), faturas: faturasAtualizadas });
  } catch (error) {
    const timedOut = error instanceof MercadoPagoTimeoutError;
    console.error('CSV import failed', {
      requestId,
      stage: currentStage,
      durationMs: Date.now() - requestStartedAt,
      errorName: error instanceof Error ? error.name : 'unknown',
    });
    return NextResponse.json(
      { error: timedOut ? 'O Mercado Pago demorou para confirmar sua assinatura. Tente novamente em instantes.' : 'Não foi possível concluir a importação. Verifique sua conexão e tente novamente.' },
      { status: timedOut ? 504 : 503 },
    );
  }
}
