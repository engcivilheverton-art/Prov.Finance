'use client';

import { useState, type FormEvent } from 'react';
import { deleteField, doc, setDoc, updateDoc, writeBatch } from 'firebase/firestore';
import { Modal } from '@/components/Modal';
import { PremiumBadge } from '@/components/PremiumBadge';
import { UpgradeModal } from '@/components/UpgradeModal';
import { useAuth } from '@/lib/auth-context';
import { useColecao } from '@/lib/colecao';
import { usePlanLimits } from '@/lib/use-plan-limits';
import { rotuloYm, ymAtual } from '@/lib/datas';
import { db } from '@/lib/firebase';
import { arredondar, brl } from '@/lib/formato';
import { CATEGORIAS_FIXA, type Com, type ContaFixa, type PagamentosFixas } from '@/types/finance';
import type { ContaBancaria, MovimentacaoConta } from '@/types/contas';
import { chaveDe, useColecoes } from '@/lib/colecoes';

const dataBrasileira = (data: string) => /^\d{4}-\d{2}-\d{2}$/.test(data) ? data.slice(8, 10) + '/' + data.slice(5, 7) + '/' + data.slice(0, 4) : data;

function FormFixa({ inicial, onSalvar, onCancelar }: { inicial: ContaFixa | null; onSalvar: (c: ContaFixa) => Promise<void>; onCancelar: () => void }) {
  const [nome, setNome] = useState(inicial?.nome ?? '');
  const [categoria, setCategoria] = useState(inicial?.categoria ?? CATEGORIAS_FIXA[0]);
  const [valor, setValor] = useState(inicial ? String(inicial.valor) : '');
  const [dia, setDia] = useState(inicial?.dia ? String(inicial.dia) : '');
  const [erro, setErro] = useState('');

  async function enviar(ev: FormEvent) {
    ev.preventDefault();
    const v = Number(valor.replace(',', '.'));
    const d = dia ? Number(dia) : undefined;
    if (!nome.trim()) return setErro('Informe o nome da conta.');
    if (!(v > 0)) return setErro('Informe um valor maior que zero.');
    if (d !== undefined && (!Number.isInteger(d) || d < 1 || d > 31)) return setErro('O dia deve ficar entre 1 e 31.');
    try {
      await onSalvar({ nome: nome.trim(), categoria, valor: v, dia: d });
    } catch (error) {
      setErro(error instanceof Error ? error.message : 'Não foi possível salvar. Tente novamente.');
    }
  }

  return (
    <form onSubmit={enviar} className="pilha">
      <div className="grade-2">
        <div className="campo col-total"><label htmlFor="x-nome">Nome</label><input id="x-nome" value={nome} onChange={(e) => setNome(e.target.value)} autoFocus placeholder="Ex.: Condomínio, internet" /></div>
        <div className="campo"><label htmlFor="x-cat">Categoria</label><select id="x-cat" value={categoria} onChange={(e) => setCategoria(e.target.value)}>{CATEGORIAS_FIXA.map((c) => <option key={c}>{c}</option>)}</select></div>
        <div className="campo"><label htmlFor="x-val">Valor (R$)</label><input id="x-val" inputMode="decimal" value={valor} onChange={(e) => setValor(e.target.value)} /></div>
        <div className="campo"><label htmlFor="x-dia">Dia do vencimento</label><input id="x-dia" inputMode="numeric" value={dia} onChange={(e) => setDia(e.target.value)} /></div>
      </div>
      {erro && <div className="aviso aviso-erro" role="alert">{erro}</div>}
      <div className="acoes" style={{ justifyContent: 'flex-end' }}>
        <button type="button" className="btn btn-sec" onClick={onCancelar}>Cancelar</button>
        <button type="submit" className="btn">Salvar</button>
      </div>
    </form>
  );
}

export default function FixasPage() {
  const { user } = useAuth();
  const limites = usePlanLimits();
  const uid = user?.uid;
  const contas = useColecao<ContaFixa>(uid ? ['users', uid, 'fixas'] : null);
  const pagamentos = useColecao<PagamentosFixas>(uid ? ['users', uid, 'fixasPagas'] : null);
  const bancos = useColecao<ContaBancaria>(uid ? ['users', uid, 'contas'] : null);
  const caminhosMovimentacoes = uid && !bancos.carregando
    ? bancos.itens.map((conta) => ['users', uid, 'contas', conta.id, 'movimentacoes'])
    : null;
  const movimentacoes = useColecoes<MovimentacaoConta>(caminhosMovimentacoes);
  const [ym, setYm] = useState(ymAtual());
  const [edicao, setEdicao] = useState<Com<ContaFixa> | 'nova' | null>(null);
  const [upgrade, setUpgrade] = useState(false);
  const [vinculando, setVinculando] = useState<string | null>(null);
  const podeAdicionar = limites.canAdd('fixedAccounts', contas.itens.length);

  function mudarMes(delta: number) {
    const [ano, mes] = ym.split('-').map(Number);
    if (!ano || !mes) return;
    const proximo = new Date(ano, mes - 1 + delta, 1);
    setYm(`${proximo.getFullYear()}-${String(proximo.getMonth() + 1).padStart(2, '0')}`);
  }

  const pagamentoMes = pagamentos.itens.find((p) => p.id === ym);
  const pagas = pagamentoMes?.pagas ?? {};
  const detalhes = pagamentoMes?.detalhes ?? {};
  const hoje = new Date();
  const hojeIso = `${hoje.getFullYear()}-${String(hoje.getMonth() + 1).padStart(2, '0')}-${String(hoje.getDate()).padStart(2, '0')}`;
  const movimentosDoMes = bancos.itens.flatMap((conta) => (movimentacoes.dados[chaveDe(['users', uid ?? '', 'contas', conta.id, 'movimentacoes'])] ?? [])
    .map((movimento) => ({ ...movimento, contaId: conta.id, nomeConta: conta.nome })));
  const disponiveisParaVinculo = movimentosDoMes.filter((movimento) =>
    movimento.data.startsWith(ym) && movimento.tipo === 'saida' && !movimento.ignorada
      && (!movimento.contaFixaId || movimento.contaFixaId === vinculando));

  const total = arredondar(contas.itens.reduce((a, c) => a + c.valor, 0));
  const valorConsiderado = (c: Com<ContaFixa>) => pagas[c.id] ? (detalhes[c.id]?.valorPago ?? c.valor) : c.valor;
  const totalPago = arredondar(contas.itens.filter((c) => pagas[c.id]).reduce((a, c) => a + valorConsiderado(c), 0));
  const pct = total > 0 ? Math.min(100, Math.round((totalPago / total) * 100)) : 0;
  const pendentes = contas.itens.filter((c) => !pagas[c.id]).sort((a, b) => (a.dia ?? 99) - (b.dia ?? 99));
  const quitadas = contas.itens.filter((c) => pagas[c.id]).sort((a, b) => (a.dia ?? 99) - (b.dia ?? 99));

  function estaAtrasada(c: Com<ContaFixa>) {
    return !pagas[c.id] && !!c.dia && (ym < hojeIso.slice(0, 7) || (ym === hojeIso.slice(0, 7) && c.dia < hoje.getDate()));
  }

  async function alternar(c: Com<ContaFixa>) {
    if (!uid || !/^\d{4}-\d{2}$/.test(ym)) return;
    const ref = doc(db, 'users', uid, 'fixasPagas', ym);
    const atual = detalhes[c.id];
    if (pagas[c.id] && atual?.movimentacaoId && atual.contaId) {
      const batch = writeBatch(db);
      batch.update(doc(db, 'users', uid, 'contas', atual.contaId, 'movimentacoes', atual.movimentacaoId), { contaFixaId: deleteField(), ymFixa: deleteField() });
      batch.set(ref, { pagas: { [c.id]: false }, detalhes: { [c.id]: { valorPago: c.valor, dataPagamento: hojeIso } } }, { merge: true });
      await batch.commit();
    } else if (pagas[c.id]) {
      await setDoc(ref, { pagas: { [c.id]: false } }, { merge: true });
    } else {
      await setDoc(ref, {
        pagas: { [c.id]: true },
        detalhes: { [c.id]: { valorPago: c.valor, dataPagamento: hojeIso } },
      }, { merge: true });
    }
  }

  async function vincular(c: Com<ContaFixa>, movimento: (typeof movimentosDoMes)[number]) {
    if (!uid) return;
    const refPagamento = doc(db, 'users', uid, 'fixasPagas', ym);
    const refMovimento = doc(db, 'users', uid, 'contas', movimento.contaId, 'movimentacoes', movimento.id);
    const batch = writeBatch(db);
    const anterior = detalhes[c.id];
    if (anterior?.movimentacaoId && anterior.contaId && (anterior.movimentacaoId !== movimento.id || anterior.contaId !== movimento.contaId)) {
      batch.update(doc(db, 'users', uid, 'contas', anterior.contaId, 'movimentacoes', anterior.movimentacaoId), { contaFixaId: deleteField(), ymFixa: deleteField() });
    }
    batch.update(refMovimento, { contaFixaId: c.id, ymFixa: ym });
    batch.set(refPagamento, {
      pagas: { [c.id]: true },
      detalhes: { [c.id]: { valorPago: movimento.valor, dataPagamento: movimento.data, contaId: movimento.contaId, movimentacaoId: movimento.id } },
    }, { merge: true });
    await batch.commit();
    setVinculando(null);
  }

  async function desvincular(c: Com<ContaFixa>) {
    if (!uid) return;
    const detalhe = detalhes[c.id];
    const batch = writeBatch(db);
    if (detalhe?.movimentacaoId && detalhe.contaId) {
      batch.update(doc(db, 'users', uid, 'contas', detalhe.contaId, 'movimentacoes', detalhe.movimentacaoId), { contaFixaId: deleteField(), ymFixa: deleteField() });
    }
    batch.set(doc(db, 'users', uid, 'fixasPagas', ym), { pagas: { [c.id]: false }, detalhes: { [c.id]: { valorPago: c.valor, dataPagamento: hojeIso } } }, { merge: true });
    await batch.commit();
  }

  async function excluir(c: Com<ContaFixa>) {
    if (!uid) return;
    if (!confirm(`Excluir "${c.nome}"?`)) return;
    const registros = pagamentos.itens.flatMap((mes) => {
      const detalhe = mes.detalhes?.[c.id];
      return detalhe?.movimentacaoId && detalhe.contaId ? [{ ym: mes.id, detalhe }] : [];
    });
    for (const registro of registros) {
      await updateDoc(doc(db, 'users', uid, 'contas', registro.detalhe.contaId!, 'movimentacoes', registro.detalhe.movimentacaoId!), { contaFixaId: deleteField(), ymFixa: deleteField() });
      await setDoc(doc(db, 'users', uid, 'fixasPagas', registro.ym), { pagas: { [c.id]: false } }, { merge: true });
    }
    await contas.remover(c.id);
  }

  const linha = (c: Com<ContaFixa>, paga: boolean) => (
    <div key={c.id} className="linha" style={{ flexWrap: 'wrap' }}>
      <button type="button" role="checkbox" aria-checked={paga} aria-label={`${c.nome}: ${paga ? 'paga' : 'pendente'}`} className="check" onClick={() => void alternar(c)}>{paga ? '✓' : ''}</button>
      <div className="grow">
        <div className="titulo" style={paga ? { textDecoration: 'line-through', color: 'var(--suave)' } : undefined}>{c.nome}</div>
        <div className="pequeno suave">{c.categoria}{c.dia ? ` · vence dia ${c.dia}` : ''} · {paga ? 'Paga' : estaAtrasada(c) ? 'Atrasada' : 'Pendente'}</div>
        {paga && detalhes[c.id] && <div className="pequeno suave">Pago em {dataBrasileira(detalhes[c.id].dataPagamento)} · valor pago {brl(detalhes[c.id].valorPago)}{detalhes[c.id].contaId ? ` · ${bancos.itens.find((b) => b.id === detalhes[c.id].contaId)?.nome ?? 'conta bancária'}` : ' · informado manualmente'}</div>}
      </div>
      <span className="num" style={paga ? { color: 'var(--suave)' } : undefined}>{brl(paga ? valorConsiderado(c) : c.valor)}</span>
      <div className="acoes">
        <button type="button" className="btn btn-sec btn-mini" onClick={() => setVinculando(vinculando === c.id ? null : c.id)}>{detalhes[c.id]?.movimentacaoId ? 'Trocar extrato' : 'Vincular extrato'}</button>
        {detalhes[c.id]?.movimentacaoId && <button type="button" className="btn btn-sec btn-mini" onClick={() => void desvincular(c)}>Desvincular</button>}
        <button type="button" className="btn btn-sec btn-mini" onClick={() => setEdicao(c)}>Editar</button>
        <button type="button" className="btn btn-perigo btn-mini" aria-label={`Excluir ${c.nome}`} onClick={() => void excluir(c)}>✕</button>
      </div>
      {vinculando === c.id && <div className="card card-corpo" style={{ width: '100%', marginTop: '.5rem' }}>
        <strong>Escolha o pagamento no extrato de {rotuloYm(ym)}</strong>
        {!disponiveisParaVinculo.length ? <p className="suave pequeno">Nenhuma saída disponível neste mês. Importe o extrato da conta ou marque o pagamento manualmente.</p> : <div className="lista">{[...disponiveisParaVinculo].sort((a, b) => Number(Math.abs(a.valor - c.valor) >= .01) - Number(Math.abs(b.valor - c.valor) >= .01) || a.data.localeCompare(b.data)).map((m) => <div className="linha" key={`${m.contaId}/${m.id}`}>
          <span>{dataBrasileira(m.data)}</span><span className="grow"><strong>{m.descricao}</strong><small className="suave" style={{ display: 'block' }}>{m.nomeConta}{Math.abs(m.valor - c.valor) < .01 ? ' · valor igual' : ''}</small></span><b>{brl(m.valor)}</b><button type="button" className="btn btn-mini" onClick={() => void vincular(c, m)}>Vincular e marcar paga</button>
        </div>)}</div>}
      </div>}
    </div>
  );

  return (
    <>
      <div className="pagina-cab">
        <div><div className="sub">Recorrentes</div><h1>Contas fixas</h1></div>
        <div className="acoes">
          <button type="button" className="btn btn-sec mes-nav-btn" aria-label="Mês anterior" title="Mês anterior" onClick={() => mudarMes(-1)}>‹</button>
          <input type="month" className="mes-input campo" aria-label="Mês de controle" value={ym} onChange={(e) => setYm(e.target.value)}
            style={{ minHeight: 44, padding: '.5rem .7rem', border: '1px solid var(--linha)', borderRadius: 10, background: 'var(--card)', color: 'var(--ink)' }} />
          <button type="button" className="btn btn-sec mes-nav-btn" aria-label="Próximo mês" title="Próximo mês" onClick={() => mudarMes(1)}>›</button>
          <button type="button" className="btn" disabled={limites.carregando} onClick={() => podeAdicionar ? setEdicao('nova') : setUpgrade(true)}>
            Nova conta {!podeAdicionar && <PremiumBadge />}
          </button>
        </div>
      </div>

      {(contas.erro || pagamentos.erro || bancos.erro || movimentacoes.erro) && <div className="aviso aviso-erro" role="alert">{contas.erro ?? pagamentos.erro ?? bancos.erro ?? movimentacoes.erro}</div>}
      {contas.carregando ? <p className="suave">Carregando…</p> : !contas.itens.length ? (
        <div className="card vazio">Nenhuma conta fixa cadastrada.</div>
      ) : (
        <>
          <div className="card card-corpo" style={{ marginBottom: '.5rem' }}>
            <div className="acoes" style={{ justifyContent: 'space-between' }}>
              <span className="suave pequeno">Pago em {/^\d{4}-\d{2}$/.test(ym) ? rotuloYm(ym) : '—'}</span>
              <span className="num">{brl(totalPago)} <span className="suave" style={{ fontWeight: 500 }}>de {brl(total)}</span></span>
            </div>
            <div className="barra" style={{ marginTop: '.6rem' }}><span style={{ width: `${pct}%`, background: pct === 100 ? 'var(--verde)' : undefined }} /></div>
            <p className="pequeno suave" style={{ margin: '.6rem 0 0' }}>Vincule um débito do extrato para confirmar o pagamento e registrar o valor real. A conta fixa continua sendo considerada uma única vez no orçamento.</p>
          </div>
          {pendentes.length > 0 && <><div className="grupo-titulo">Pendentes · {pendentes.length}</div><div className="card card-corpo"><div className="lista">{pendentes.map((c) => linha(c, false))}</div></div></>}
          {quitadas.length > 0 && <><div className="grupo-titulo">Pagas no mês · {quitadas.length}</div><div className="card card-corpo"><div className="lista">{quitadas.map((c) => linha(c, true))}</div></div></>}
        </>
      )}

      <Modal aberto={edicao !== null} titulo={edicao === 'nova' ? 'Nova conta fixa' : 'Editar conta fixa'} onFechar={() => setEdicao(null)}>
        <FormFixa
          inicial={edicao && edicao !== 'nova' ? edicao : null}
          onCancelar={() => setEdicao(null)}
          onSalvar={async (dados) => {
            if (edicao && edicao !== 'nova') await contas.salvar(edicao.id, dados);
            else await limites.create('fixedAccounts', dados);
            setEdicao(null);
          }}
        />
      </Modal>
      <UpgradeModal aberto={upgrade} onFechar={() => setUpgrade(false)} recurso="contas fixas adicionais" />
    </>
  );
}
