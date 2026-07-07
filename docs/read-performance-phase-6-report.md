# Relatorio de Reavaliacao com Carga - Fase 6

Atualizado em: `2026-07-07`

## Como foi medido

Comando executado:

```bash
npm run perf:read:phase6 -- --skip-build
```

Configuracao do runner:

- `25` leituras por endpoint
- `6` clientes simultaneos
- `8` iteracoes por cliente no teste concorrente
- `24` mutacoes com concorrencia `4`
- `5` medicoes de board visivel via Playwright

Artefatos:

- resumo bruto: `docs/artifacts/read-performance-phase-6.json`
- runner: `scripts/benchmark-read-performance.mjs`

## Resultados Principais

| Cenario | Board p95 | Salao p95 | Detalhe p95 | Board visivel medio | Concorrencia p95 | Throughput de mutacoes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 200 pedidos | `8,3 ms` | `5,2 ms` | `0,3 ms` | `122,74 ms` | `49,77 ms` | `666,68 req/s` |
| 1.000 pedidos | `49,3 ms` | `26,9 ms` | `0,3 ms` | `213,06 ms` | `184,05 ms` | `540,6 req/s` |
| 5.000 pedidos | `210,6 ms` | `160,6 ms` | `0,3 ms` | `679,11 ms` | `702,53 ms` | `502,93 req/s` |

## Leitura do Resultado

1. O detalhe do pedido deixou de ser o problema. Mesmo com `5.000` pedidos seedados, o endpoint de detalhe ficou em `p95 0,3 ms`.
2. O board e o salao ainda crescem junto com o historico total. Em `5.000` pedidos, o board foi para `p95 210,6 ms` e o salao para `p95 160,6 ms`.
3. O problema dominante no limite superior nao e mais a renderizacao do cliente. O proprio runner classificou o cenario de `5.000` pedidos como gargalo de `servidor/leitura`.
4. Dentro desse gargalo, o custo ficou dividido entre repositorio e montagem do read model. No board com `5.000` pedidos, `repository-read p95 = 107,2 ms` e `read-model-assembly p95 = 91,8 ms`.
5. O cenario com multiplos clientes abertos continua aceitavel ate `1.000` pedidos, mas degrada forte em `5.000`, com `p95 702,53 ms` e throughput misto de apenas `8,48 req/s`.

## Decisao

SQLite otimizado ficou suficiente para um MVP/piloto controlado, especialmente no intervalo observado ate `1.000` pedidos seedados.

Ele nao ficou suficiente como resposta definitiva para crescimento continuo do historico no desenho atual. Quando a base sobe para `5.000` pedidos, o hot path de leitura do board e do salao ainda escala mal.

Isso significa duas coisas ao mesmo tempo:

- migrar para Postgres pode passar a fazer sentido se a expectativa operacional for crescer rapidamente ou manter historico amplo no mesmo banco ativo
- migrar so o banco nao resolve tudo, porque parte importante do custo ainda esta na montagem do read model e na estrategia de leitura do board/salao

## Recomendacao para a Fase 7

Abrir a fase 7 apenas se uma destas condicoes for verdadeira:

- o piloto vai operar com historico ativo proximo de `5.000` pedidos no mesmo arquivo
- a operacao precisa sustentar varias telas abertas simultaneamente por longos periodos com esse volume
- o negocio quer eliminar desde ja o risco de degradacao futura em vez de aceitar um piloto controlado

Se a fase 7 for aprovada, ela deve vir acompanhada de mais uma intervencao no read path:

- limitar leitura operacional a janela ativa
- ou materializar um read model operacional proprio para board e salao

Sem isso, trocar SQLite por Postgres melhora apenas a parte de repositorio e deixa parte relevante do custo intacta.
