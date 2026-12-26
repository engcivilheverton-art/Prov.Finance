'use client';

import { useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { Modal } from '@/components/Modal';
import { PremiumBadge } from '@/components/PremiumBadge';
import { UpgradeModal } from '@/components/UpgradeModal';
import { GerenciadorCategorias, ResumoCategorias, SeletorCategoria } from '@/components/CategoriasCSV';
import { useAuth } from '@/lib/auth-context';
import { usePlanLimits } from '@/lib/use-plan-limits';
import { resumoCartao } from '@/lib/cartoes';
import { editarLancamentoCsv, excluirFatura, FaturaPagaError, PremiumRequiredError, importarItens } from '@/lib/cartoes-db';
import { useColecao } from '@/lib/colecao';
import { decodificar, lerCsv, NOMES_BANCO, sugerirMesFatura, totalGastos, type ResultadoCsv } from '@/lib/csv';
import { distribuirParcelamentos, redirecionarFaturasPagas } from '@/lib/csv/parcelamentos';
import { MESES, montarYm, rotuloYm, ymAtual } from '@/lib/datas';
import { brl } from '@/lib/formato';
import { chaveBase, SEM_CATEGORIA, type CategoriaComId } from '@/lib/categorias';
import { useCategorias } from '@/lib/use-categorias';
import type { Cartao, Com, Fatura, ItemFatura } from '@/types/finance';

type Aviso = { tipo: 'ok' | 'erro'; texto: string };

function Lancamentos({ uid, cartaoId, ym, origem, categorias, premium, categoriaDe, onDefinirRegra, onUpgrade }: {
  uid: string; cartaoId: string; ym: string; origem: Fatura['origem']; categorias: CategoriaComId[]; premium: boolean;
  categoriaDe: (descricao: string) => string; onDefinirRegra: (descricao: string, categoriaId: string | null) => Promise<void>; onUpgrade: () => void;
}) {
  const { itens, carregando } = useColecao<ItemFatura>(['users', uid, 'cartoes', cartaoId, 'faturas', ym, 'itens']);
  const [erroCategoria, setErroCategoria] = useState('');
  const [erroAcao, setErroAcao] = useState('');
  const [mensagemAcao, setMensagemAcao] = useState('');
  const [salvandoItem, setSalvandoItem] = useState('');
  if (carregando) return <p className="suave pequeno">Carregando lançamentos…</p>;
  if (!itens.length) return <p className="suave pequeno">Nenhum lançamento importado para esta fatura.</p>;

  const ordenar = (a: ItemFatura, b: ItemFatura) => b.data.split('/').reverse().join('').localeCompare(a.data.split('/').reverse().join(''));
  const grupos = [
    { titulo: 'Transações ignoradas (fora do total)', lista: itens.filter((i) => !i.programado && i.ignorado).sort(ordenar) },
    { titulo: 'Gastos', lista: itens.filter((i) => !i.programado && !i.ignorado && i.valor > 0).sort(ordenar) },
    { titulo: 'Pagamentos e estornos', lista: itens.filter((i) => !i.programado && !i.ignorado && i.valor < 0).sort(ordenar) },
    { titulo: 'Parcelamentos futuros (não entram no total)', lista: itens.filter((i) => i.programado).sort(ordenar) },
  ].filter((g) => g.lista.length);

  async function alterarCategoria(descricao: string, categoriaId: string | null) {
    if (!premium) { onUpgrade(); return; }
    setErroCategoria('');
    try { await onDefinirRegra(descricao, categoriaId); }
    catch (e) { setErroCategoria(e instanceof Error ? e.message : 'Não foi possível salvar a categoria.'); }
  }

  async function alterarAcao(item: Com<ItemFatura>, acao: 'ignorar' | 'pagamento' | 'adiantamento' | 'despesa') {
    setErroAcao(''); setMensagemAcao(''); setSalvandoItem(item.id);
    try {
      const resultado = await editarLancamentoCsv(uid, cartaoId, ym, item.id, acao);
      setMensagemAcao(acao === 'ignorar'
        ? 'Transação ignorada nesta fatura e nas próximas importações com a mesma descrição.'
        : acao === 'pagamento'
          ? 'Lançamento considerado como pagamento nesta fatura e nas próximas importações com a mesma descrição.'
          : acao === 'adiantamento'
            ? resultado.totalDeclarado
              ? `Adiantamento marcado. O CSV já informa o total líquido de ${brl(resultado.total)}, então ele foi preservado para não descontar o pagamento duas vezes.`
              : `Adiantamento aplicado. O total da fatura foi atualizado para ${brl(resultado.total)} e a regra será usada nas próximas importações.`
            : 'Lançamento restaurado como gasto nesta fatura e nas próximas importações com a mesma descrição.');
    } catch (error) { setErroAcao(error instanceof Error ? error.message : 'Não foi possível editar a transação.'); }
    finally { setSalvandoItem(''); }
  }

  return (
    <div>
      <ResumoCategorias itens={itens} categoriaDe={categoriaDe} />
      {erroCategoria && <div className="aviso aviso-erro" role="alert">{erroCategoria}</div>}
      {erroAcao && <div className="aviso aviso-erro" role="alert">{erroAcao}</div>}
      {mensagemAcao && <div className="aviso aviso-ok" role="status">{mensagemAcao}</div>}
      <p className="suave pequeno">A categoria escolhida cria uma regra para este estabelecimento, incluindo parcelas e próximas importações.</p>
      {grupos.map((g) => (
        <div key={g.titulo}>
          <div className="grupo-titulo">{g.titulo} · {g.lista.length}</div>
          <table className="tabela-itens"><tbody>
            {g.lista.map((i) => (
              <tr key={i.id}>
                <td>{i.data}</td>
                <td className={!i.programado && i.valor > 0 && categoriaDe(i.descricao) === SEM_CATEGORIA ? 'categoria-item-sem' : ''}>
                  {i.descricao}{i.parcela && <span className="selo selo-azul" style={{ marginLeft: '.4rem' }}>{i.parcela}</span>}
                </td>
                <td><SeletorCategoria item={i} categoria={categoriaDe(i.descricao)} categorias={categorias} premium={premium}
                  onChange={(categoriaId) => void alterarCategoria(i.descricao, categoriaId)} onUpgrade={onUpgrade} /></td>
                <td>{origem === 'csv' && !i.programado && <select className="filtro" aria-label={`Editar transação ${i.descricao}`} value="" disabled={salvandoItem === i.id}
                  onChange={(event) => { const action = event.target.value as 'ignorar' | 'pagamento' | 'adiantamento' | 'despesa'; if (action) void alterarAcao(i, action); }}>
                  <option value="">Editar…</option><option value="ignorar">Ignorar transação</option><option value="pagamento">Considerar como pagamento</option>{i.valor < 0 && <option value="adiantamento">Adiantamento de fatura</option>}<option value="despesa">Restaurar como gasto</option>
                </select>}</td>
                <td className={`num ${i.valor < 0 ? 'pos' : ''}`}>{brl(Math.abs(i.valor))}</td>
              </tr>
            ))}
          </tbody></table>
        </div>
      ))}
    </div>
  );
}

function FormFatura({ inicial, onSalvar, onCancelar }: { inicial: Com<Fatura> | null; onSalvar: (ym: string, f: Fatura) => Promise<void>; onCancelar: () => void }) {
  const base = inicial?.id ?? ymAtual();
  const [mes, setMes] = useState(Number(base.split('-')[1]));
  const [ano, setAno] = useState(Number(base.split('-')[0]));
  const [valor, setValor] = useState(inicial ? String(inicial.valor) : '');
  const [status, setStatus] = useState<Fatura['status']>(inicial?.status ?? 'Pendente');
  const [erro, setErro] = useState('');

  async function enviar(ev: FormEvent) {
    ev.preventDefault();
    const v = Number(valor.replace(',', '.'));
    if (!valor || Number.isNaN(v) || v < 0) return setErro('Informe o valor da fatura.');
    if (ano < 2020 || ano > 2040) return setErro('Ano inválido.');
    try {
      await onSalvar(montarYm(ano, mes), { valor: v, status, origem: inicial?.origem ?? 'manual', atualizadaEm: new Date().toISOString() });
    } catch (e) {
      setErro(e instanceof Error && e.message === 'duplicada' ? 'Já existe uma fatura neste mês. Edite a existente.' : 'Não foi possível salvar.');
    }
  }

  return (
    <form onSubmit={enviar} className="pilha">
      <div className="grade-2">
        <div className="campo"><label htmlFor="f-mes">Mês da fatura</label><select id="f-mes" value={mes} disabled={!!inicial} onChange={(e) => setMes(Number(e.target.value))}>{MESES.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}</select></div>
        <div className="campo"><label htmlFor="f-ano">Ano</label><input id="f-ano" type="number" value={ano} disabled={!!inicial} onChange={(e) => setAno(Number(e.target.value))} /></div>
        <div className="campo"><label htmlFor="f-val">Valor (R$)</label><input id="f-val" inputMode="decimal" value={valor} onChange={(e) => setValor(e.target.value)} placeholder="0,00" autoFocus /></div>
        <div className="campo"><label htmlFor="f-st">Situação</label><select id="f-st" value={status} onChange={(e) => setStatus(e.target.value as Fatura['status'])}><option>Pendente</option><option>Pago</option></select></div>
      </div>
      {inicial?.origem === 'csv' && <div className="aviso aviso-alerta">Esta fatura veio de um CSV. Se importar outro arquivo, o valor volta a ser a soma dos lançamentos.</div>}
      {erro && <div className="aviso aviso-erro" role="alert">{erro}</div>}
      <div className="acoes" style={{ justifyContent: 'flex-end' }}>
        <button type="button" className="btn btn-sec" onClick={onCancelar}>Cancelar</button>
        <button type="submit" className="btn">Salvar</button>
      </div>
    </form>
  );
}

function ImportarCsv({ uid, cartaoId, res, faturas, onFim }: { uid: string; cartaoId: string; res: ResultadoCsv; faturas: Com<Fatura>[]; onFim: (a: Aviso | null) => void }) {
  const regrasImportacao = useColecao<{ chave: string; acao: 'ignorar' | 'pagamento' | 'adiantamento' | 'despesa' }>(['users', uid, 'regrasImportacaoCsv']);
  const acoesPorChave = new Map(regrasImportacao.itens.map((regra) => [chaveBase(regra.chave), regra.acao]));
  const itensComRegras = res.itens.map((item) => {
    const acao = acoesPorChave.get(chaveBase(item.descricao));
    if (acao === 'ignorar') return { ...item, ignorado: true };
    if (acao === 'pagamento') return { ...item, valor: -Math.abs(item.valor), ignorado: false };
    if (acao === 'adiantamento') return { ...item, valor: -Math.abs(item.valor), ignorado: false, adiantamentoFatura: true };
    if (acao === 'despesa') return { ...item, valor: Math.abs(item.valor), ignorado: false };
    return item;
  });
  const sugerido = sugerirMesFatura(res);
  const [mes, setMes] = useState(Number(sugerido.split('-')[1]));
  const [ano, setAno] = useState(Number(sugerido.split('-')[0]));
  const [importando, setImportando] = useState(false);
  const ym = montarYm(ano, mes);
  const gastos = itensComRegras.filter((i) => !i.programado && !i.ignorado && i.valor > 0);
  let faturasPlanejadas: ReturnType<typeof distribuirParcelamentos> = [];
  let remanejamentos: ReturnType<typeof redirecionarFaturasPagas>['remanejamentos'] = [];
  let erroDistribuicao = '';
  try {
    const planejadas = distribuirParcelamentos(itensComRegras, ym);
    const statusPorYm = new Map<string, string | undefined>(faturas.map((fatura) => [fatura.id, fatura.status] as const));
    const resultado = redirecionarFaturasPagas(planejadas, statusPorYm);
    faturasPlanejadas = resultado.faturas;
    remanejamentos = resultado.remanejamentos;
  }
  catch (error) { erroDistribuicao = error instanceof Error ? error.message : 'Não foi possível distribuir as parcelas deste arquivo.'; }
  const resumoFaturas = faturasPlanejadas.map((fatura) => ({ ym: fatura.ym, quantidade: fatura.itens.length, valor: totalGastos(fatura.itens) }));

  async function confirmar() {
    setImportando(true);
    try {
      const r = await importarItens(uid, cartaoId, ym, res.itens, res.totalFatura);
      const resumo = r.faturas.length ? ` Faturas atualizadas: ${r.faturas.map((f) => `${rotuloYm(f.ym)} (${f.quantidade} novo(s), total ${brl(f.valor)})`).join('; ')}.` : '';
      onFim({ tipo: 'ok', texto: `${r.novos} lançamento(s) novo(s), ${r.ignorados} já existente(s).${resumo}` });
    } catch (e) {
      const texto = e instanceof FaturaPagaError
        ? e.message
        : e instanceof PremiumRequiredError
          ? 'Esta funcionalidade é exclusiva do plano Premium.'
          : e instanceof Error
            ? e.message
            : 'Não foi possível importar. Tente novamente.';
      onFim({ tipo: 'erro', texto });
    } finally {
      setImportando(false);
    }
  }

  return (
    <div className="pilha">
      <div className="aviso aviso-info">
        <b>{NOMES_BANCO[res.banco]}</b> · {res.itens.length} lançamento(s) lido(s) · gastos {brl(totalGastos(itensComRegras))} ({gastos.length})
        {res.itens.some((i) => i.programado) && ` · ${res.itens.filter((i) => i.programado).length} lançamento(s) futuro(s) identificado(s)`}
      </div>
      {res.totalFatura !== undefined && <div className="aviso aviso-info">Total da fatura informado pelo banco: <b>{brl(res.totalFatura)}</b>. Esse valor inclui saldo anterior e pagamentos; os gastos continuam separados para as análises.</div>}
      {regrasImportacao.carregando ? <div className="aviso aviso-info">Buscando suas regras salvas antes de importar…</div> : <p className="suave pequeno">As regras salvas de ignorar, pagamento ou gasto serão aplicadas também a este arquivo.</p>}
      {res.banco !== 'bradesco' && <div className="aviso aviso-alerta">Leitor automático para {NOMES_BANCO[res.banco]}: confira se o total acima bate com a sua fatura antes de confirmar.</div>}
      <p className="suave pequeno">A data da compra e o número da parcela determinam a fatura: uma compra feita em novembro, por exemplo, começa a ser cobrada na fatura de dezembro. Para lançamentos sem parcela, o mês de referência abaixo será usado como fatura.</p>
      <div className="grade-2">
        <div className="campo"><label htmlFor="i-mes">Mês de referência</label><select id="i-mes" value={mes} onChange={(e) => setMes(Number(e.target.value))}>{MESES.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}</select></div>
        <div className="campo"><label htmlFor="i-ano">Ano</label><input id="i-ano" type="number" value={ano} onChange={(e) => setAno(Number(e.target.value))} /></div>
      </div>
      {resumoFaturas.length > 0 && <div className="aviso aviso-info">Distribuição prevista por fatura: {resumoFaturas.map((f) => `${rotuloYm(f.ym)} (${f.quantidade} lançamento(s), ${brl(f.valor)})`).join('; ')}. Os valores serão somados ao total de cada fatura.</div>}
      {erroDistribuicao && <div className="aviso aviso-erro" role="alert">{erroDistribuicao}</div>}
      {remanejamentos.length > 0 && <div className="aviso aviso-info">Lançamentos previstos para faturas já pagas serão encaminhados para a próxima fatura em aberto: {remanejamentos.map((remanejamento) => `${rotuloYm(remanejamento.deYm)} → ${rotuloYm(remanejamento.paraYm)} (${remanejamento.quantidade} lançamento(s))`).join('; ')}.</div>}
      <div className="acoes" style={{ justifyContent: 'flex-end' }}>
        <button type="button" className="btn btn-sec" onClick={() => onFim(null)}>Cancelar</button>
        <button type="button" className="btn" disabled={importando || !!erroDistribuicao || regrasImportacao.carregando} onClick={() => void confirmar()}>{importando ? 'Importando…' : 'Importar'}</button>
      </div>
    </div>
  );
}

export default function CartaoDetalhe() {
  const { id } = useParams<{ id: string }>();
  const { user } = useAuth();
  const assinatura = usePlanLimits();
  const uid = user?.uid;
  const categoriasCSV = useCategorias(uid);
  const cartoes = useColecao<Cartao>(uid ? ['users', uid, 'cartoes'] : null);
  const faturasCol = useColecao<Fatura>(uid ? ['users', uid, 'cartoes', id, 'faturas'] : null);
  const cartao = cartoes.itens.find((c) => c.id === id);
  const faturas = [...faturasCol.itens].sort((a, b) => b.id.localeCompare(a.id));
  const resumo = resumoCartao(faturas, cartao?.limite);

  const inputArquivo = useRef<HTMLInputElement>(null);
  const [aviso, setAviso] = useState<Aviso | null>(null);
  const [edicao, setEdicao] = useState<Com<Fatura> | 'nova' | null>(null);
  const [importacao, setImportacao] = useState<ResultadoCsv | null>(null);
  const [abertas, setAbertas] = useState<Record<string, boolean>>({});
  const [anterioresAbertas, setAnterioresAbertas] = useState(false);
  const [upgrade, setUpgrade] = useState(false);
  const [upgradeRecurso, setUpgradeRecurso] = useState('importação de CSV');
  const [gerenciadorAberto, setGerenciadorAberto] = useState(false);

  function pedirUpgradeCategorias() { setUpgradeRecurso('edição de categorias'); setUpgrade(true); }
  async function comPremiumCategorias<T>(acao: () => Promise<T>): Promise<T | undefined> {
    if (assinatura.carregando || !assinatura.premium) { pedirUpgradeCategorias(); return undefined; }
    return acao();
  }

  async function lerArquivo(arquivo: File | undefined) {
    if (!arquivo) return;
    setAviso(null);
    try {
      const res = lerCsv(decodificar(await arquivo.arrayBuffer()));
      if (!res.itens.length) setAviso({ tipo: 'erro', texto: 'Não encontrei lançamentos neste arquivo. Ele precisa ser o CSV da fatura do cartão.' });
      else setImportacao(res);
    } catch {
      setAviso({ tipo: 'erro', texto: 'Não foi possível ler o arquivo.' });
    }
    if (inputArquivo.current) inputArquivo.current.value = '';
  }

  if (cartoes.carregando) return <p className="suave">Carregando…</p>;
  if (!cartao || !uid) return <><p>Cartão não encontrado.</p><Link href="/cartoes">← Voltar</Link></>;

  const faturasPagas = faturas.filter((f) => f.status === 'Pago');
  const faturasEmAberto = faturas.filter((f) => f.status !== 'Pago');
  const proximaFatura = resumo.proxima;
  const outrasFaturas = faturasEmAberto
    .filter((f) => f.id !== proximaFatura?.id)
    .sort((a, b) => a.id.localeCompare(b.id));
  const renderFatura = (f: Com<Fatura>, tipo: 'proxima' | 'outra' | 'paga') => {
    const atrasada = f.status === 'Pendente' && f.id < ymAtual();
    return (
      <div key={f.id} className={`fatura-item fatura-${tipo}`}>
        <div className="linha">
          <div className="grow">
            <div className="titulo">{rotuloYm(f.id)}</div>
            <div className="pequeno suave">{f.origem === 'csv' ? 'Importada do CSV' : 'Lançada manualmente'}</div>
          </div>
          {tipo === 'proxima' && <span className="selo selo-azul">Próxima fatura</span>}
          <span className={`selo ${f.status === 'Pago' ? 'selo-verde' : atrasada ? 'selo-verm' : 'selo-ambar'}`}>{f.status === 'Pago' ? 'Paga' : atrasada ? 'Em atraso' : 'Em aberto'}</span>
          <span className="num">{brl(f.valor)}</span>
          <div className="acoes">
            <button type="button" className="btn btn-sec btn-mini" onClick={() => setAbertas((a) => ({ ...a, [f.id]: !a[f.id] }))}>{abertas[f.id] ? 'Ocultar' : 'Lançamentos'}</button>
            <button type="button" className="btn btn-sec btn-mini" onClick={() => void faturasCol.mesclar(f.id, { status: f.status === 'Pago' ? 'Pendente' : 'Pago' })}>{f.status === 'Pago' ? 'Desfazer' : 'Marcar paga'}</button>
            <button type="button" className="btn btn-sec btn-mini" onClick={() => setEdicao(f)}>Editar</button>
            <button type="button" className="btn btn-perigo btn-mini" aria-label={`Excluir fatura de ${rotuloYm(f.id)}`} onClick={() => { if (confirm(`Excluir a fatura de ${rotuloYm(f.id)} e seus lançamentos?`)) void excluirFatura(uid, id, f.id); }}>✕</button>
          </div>
        </div>
        {abertas[f.id] && <div style={{ padding: '0 0 1rem' }}><Lancamentos uid={uid} cartaoId={id} ym={f.id} origem={f.origem} categorias={categoriasCSV.categoriasAtivas} premium={assinatura.premium} categoriaDe={categoriasCSV.categoriaDe}
          onDefinirRegra={categoriasCSV.definirRegra} onUpgrade={pedirUpgradeCategorias} /></div>}
      </div>
    );
  };

  return (
    <>
      <Link href="/cartoes" className="pequeno">← Cartões</Link>
      <div className="pagina-cab" style={{ marginTop: '.6rem' }}>
        <div>
          <div className="sub">{cartao.bandeira}{cartao.diaVencimento ? ` · vence dia ${cartao.diaVencimento}` : ''}</div>
          <h1>{cartao.nome}</h1>
        </div>
        <div className="acoes">
          <input ref={inputArquivo} type="file" accept=".csv,.txt,text/csv" hidden onChange={(e) => void lerArquivo(e.target.files?.[0])} />
          {assinatura.carregando ? (
            <button type="button" className="btn btn-sec" disabled aria-busy="true">Verificando plano…</button>
          ) : assinatura.canUseCsvImport ? (
            <button type="button" className="btn btn-sec" onClick={() => inputArquivo.current?.click()}>Importar CSV</button>
          ) : (
            <button type="button" className="btn btn-sec" onClick={() => setUpgrade(true)}>Importar CSV <PremiumBadge /></button>
          )}
          <button type="button" className="btn btn-sec" disabled={assinatura.carregando || categoriasCSV.carregando} onClick={() => assinatura.premium ? setGerenciadorAberto(true) : pedirUpgradeCategorias()}>
            🏷 Categorias {!assinatura.carregando && !categoriasCSV.carregando && !assinatura.premium && <PremiumBadge />}
          </button>
          <button type="button" className="btn" onClick={() => setEdicao('nova')}>Nova fatura</button>
        </div>
      </div>

      <div className="kpis">
        <div className="k m"><small>Em aberto</small><b>{brl(resumo.emAberto)}</b></div>
        <div className="k"><small>Limite disponível</small><b>{resumo.disponivel === null ? '—' : brl(resumo.disponivel)}</b></div>
      </div>

      {!assinatura.carregando && !assinatura.premium && <div className="aviso aviso-info" style={{ marginBottom: '1rem' }}>A importação de faturas por CSV é um recurso Premium. Você continua podendo cadastrar e editar faturas manualmente. <Link href="/planos">Conheça os planos</Link>.</div>}
      {assinatura.erro && <div className="aviso aviso-alerta" role="status" style={{ marginBottom: '1rem' }}>{assinatura.erro}</div>}
      {categoriasCSV.erro && <div className="aviso aviso-erro" role="alert" style={{ marginBottom: '1rem' }}>{categoriasCSV.erro}</div>}
      {aviso && <div className={`aviso ${aviso.tipo === 'ok' ? 'aviso-ok' : 'aviso-erro'}`} role="status" style={{ marginBottom: '1rem' }}>{aviso.texto}</div>}
      <UpgradeModal aberto={upgrade} onFechar={() => setUpgrade(false)} recurso={upgradeRecurso} />
      <GerenciadorCategorias aberto={gerenciadorAberto} onFechar={() => setGerenciadorAberto(false)} categorias={categoriasCSV.categorias} regras={categoriasCSV.regras} premium={assinatura.premium}
        onAdicionar={(nome) => comPremiumCategorias(() => categoriasCSV.adicionarCategoria(nome)).then(() => undefined)}
        onSalvarPalavras={(categoria, palavras) => comPremiumCategorias(() => categoriasCSV.salvarPalavras(categoria, palavras)).then(() => undefined)}
        onRenomearCategoria={(categoriaId, nome) => comPremiumCategorias(() => categoriasCSV.renomearCategoria(categoriaId, nome)).then(() => undefined)}
        onArquivarCategoria={(categoriaId, arquivada) => comPremiumCategorias(() => categoriasCSV.arquivarCategoria(categoriaId, arquivada)).then(() => undefined)}
        onDefinirRegra={(chave, categoriaId) => comPremiumCategorias(() => categoriasCSV.definirRegra(chave, categoriaId)).then(() => undefined)}
        onRemoverRegra={(regraId) => comPremiumCategorias(() => categoriasCSV.removerRegra(regraId)).then(() => undefined)} />

      <div className="card">
        <div className="card-cab"><h2>Faturas</h2></div>
        <div className="card-corpo">
          {faturasCol.carregando ? <p className="suave">Carregando…</p> : !faturas.length ? (
            <div className="vazio">Nenhuma fatura ainda. Importe o CSV do banco ou cadastre uma fatura manualmente.</div>
          ) : (
            <div className="lista">
              {faturasPagas.length > 0 && (
                <section className="faturas-anteriores">
                  <button type="button" className="btn btn-sec btn-mini" aria-expanded={anterioresAbertas} onClick={() => setAnterioresAbertas((abertas) => !abertas)}>
                    {anterioresAbertas ? 'Ocultar faturas anteriores' : `Ver faturas anteriores (${faturasPagas.length})`}
                  </button>
                  {anterioresAbertas && <div className="lista faturas-pagas">{faturasPagas.map((f) => renderFatura(f, 'paga'))}</div>}
                </section>
              )}
              {proximaFatura && renderFatura(proximaFatura, 'proxima')}
              {outrasFaturas.map((f) => renderFatura(f, 'outra'))}
            </div>
          )}
        </div>
      </div>

      <Modal aberto={edicao !== null} titulo={edicao === 'nova' ? 'Nova fatura' : 'Editar fatura'} onFechar={() => setEdicao(null)}>
        <FormFatura
          inicial={edicao && edicao !== 'nova' ? edicao : null}
          onCancelar={() => setEdicao(null)}
          onSalvar={async (ym, dados) => {
            if (edicao === 'nova' && faturas.some((f) => f.id === ym)) throw new Error('duplicada');
            await faturasCol.salvar(ym, dados);
            setEdicao(null);
          }}
        />
      </Modal>

      <Modal aberto={importacao !== null} titulo="Importar CSV da fatura" onFechar={() => setImportacao(null)}>
        {importacao && <ImportarCsv uid={uid} cartaoId={id} res={importacao} faturas={faturas} onFim={(a) => { setImportacao(null); if (a) setAviso(a); }} />}
      </Modal>
    </>
  );
}
