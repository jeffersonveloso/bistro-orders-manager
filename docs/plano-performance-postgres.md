# Plano de Performance e Migracao para Postgres

Atualizado em: `2026-07-07`

## Objetivo

Definir um plano pragmatico para reduzir a lentidao de navegacao nas telas operacionais e, em seguida, decidir com base em evidencia se a troca de SQLite para Postgres ainda e necessaria.

## Resumo Executivo

A analise atual indica que o gargalo principal nao parece ser o SQLite isoladamente.

Os maiores pontos de risco estao no caminho de leitura:

- polling agressivo no cliente para board, detalhe e salao
- reconciliacao com provedor antes de responder leituras
- carga integral de `orders`, `kitchen_tickets` e `order_items` em memoria
- montagem de agregados e read models com varios `find` e `filter` aninhados

Conclusao pratica:

1. Corrigir primeiro o hot path de leitura mantendo SQLite
2. Medir novamente com carga representativa
3. Migrar para Postgres apenas se ainda houver gargalo real de concorrencia, throughput ou operacao

## Evidencias Atuais no Codigo

### 1. Polling frequente no cliente

Arquivo: `src/components/kds/production-client-contracts.ts`

- board: `refetchInterval: 4_000`
- detalhe do pedido: `refetchInterval: 2_500`
- salao: `refetchInterval: 4_000`

Impacto:

- gera pressao constante de leitura
- aumenta custo de render e serializacao
- amplifica qualquer ineficiencia do backend

### 2. Refresh de integracao no caminho critico da leitura

Arquivos:

- `app/api/board/route.ts`
- `app/page.tsx`
- `app/salon/page.tsx`
- `app/orders/[orderId]/page.tsx`

Hoje a aplicacao pode executar reconciliacao com o provedor antes de responder leitura. Isso aumenta latencia percebida na navegacao e mistura sincronizacao externa com consulta operacional.

### 3. Leitura full-scan para montar agregados

Arquivo: `src/infrastructure/sqlite.ts`

A funcao `loadAggregateRows()` carrega por completo:

- `orders`
- `kitchen_tickets`
- `order_items`

Depois, `listOrderAggregates()` reconstrui agregados em memoria com `filter()` por pedido.

Impacto:

- custo cresce com o total historico de pedidos, nao apenas com os pedidos ativos
- aumenta GC, serializacao e tempo de CPU

### 4. Read model do dashboard com repeticao de buscas

Arquivo: `src/application/production-service.ts`

`getDashboardData()` e `buildSalonSummary()` percorrem a mesma massa de dados diversas vezes com combinacoes de:

- `find()`
- `filter()`
- `map()`
- `flatMap()`

Impacto:

- complexidade cresce pior do que o necessario
- o backend recalcula o board inteiro a cada polling

### 5. Indices focados em sync, mas nao no fluxo operacional

Arquivo: `src/infrastructure/sqlite.ts`

Ja existem indices para provider/sync, mas faltam indices claros para o fluxo mais quente do produto, especialmente em campos usados por agregacao e update operacional.

Exemplos de candidatos:

- `kitchen_tickets(order_id, kitchen_id)`
- `order_items(order_id, kitchen_id)`
- `order_items(order_id, status)`
- `orders(created_at)`
- `orders(updated_at)`

## Observacao Sobre a Base do Repositorio

Na base SQLite presente no repositorio, os volumes sao pequenos e nao justificam, por si so, lentidao por banco:

- `orders`: 5
- `kitchen_tickets`: 9
- `order_items`: 12

Isso reforca que o problema observado hoje esta muito mais ligado ao desenho do caminho de leitura do que ao mecanismo SQLite em si.

## Meta de Decisao

Antes de aprovar a migracao para Postgres, o sistema deve responder a duas perguntas:

1. A lentidao continua depois de otimizar o hot path de leitura?
2. O gargalo remanescente e de banco ou de arquitetura de consulta/renderizacao?

## Plano Proposto

## Fase 1 - Instrumentacao e baseline

Status: `[x] Concluida`

Objetivo: medir antes de alterar.

Entregas:

- `[x]` Adicionar logs de duracao para `GET /api/board`
- `[x]` Adicionar logs de duracao para `GET /api/orders/[orderId]`
- `[x]` Adicionar logs de duracao para `GET /api/salon`
- `[x]` Medir separadamente o tempo de refresh do provider
- `[x]` Medir separadamente o tempo de leitura do repositorio
- `[x]` Medir separadamente o tempo de montagem do read model
- `[x]` Criar script de carga local com 200 pedidos
- `[x]` Criar script de carga local com 1.000 pedidos
- `[x]` Criar script de carga local com 5.000 pedidos

Estimativa:

- `0,5 a 1 dia`

## Fase 2 - Tirar sync externo do caminho de leitura

Status: `[x] Concluida`

Objetivo: separar navegacao operacional de sincronizacao externa.

Mudancas:

- `[x]` Remover `maybeRefreshRuntimeProviderSync()` das rotas de leitura
- `[x]` Remover `maybeRefreshRuntimeProviderSync()` das paginas de leitura
- `[x]` Manter sincronizacao via webhook
- `[x]` Manter sincronizacao via rota interna autenticada
- `[x]` Executar reconciliacao periodica no runtime Node em modo `anota_ai`, fora das rotas de leitura
- `[x]` Avaliar refresh manual no board via botao explicito

Resultado esperado:

- queda imediata de latencia perceptivel
- menor variacao de resposta entre requests

Estimativa:

- `0,5 a 1 dia`

## Fase 3 - Reescrever agregacao operacional

Status: `[x] Concluida`

Objetivo: parar de recalcular o mundo inteiro a cada leitura.

Mudancas:

- `[x]` Trocar `listOrderAggregates()` por montagem indexada em memoria com `Map`
- `[x]` Agrupar `tickets` e `items` por `orderId` em uma unica passada
- `[x]` Criar mapa auxiliar por `orderId`
- `[x]` Criar mapa auxiliar por `kitchenId`
- `[x]` Criar mapa auxiliar por `externalOrderId`
- `[x]` Reduzir `find/filter` repetidos em `getDashboardData()`
- `[x]` Reduzir `find/filter` repetidos em `buildSalonSummary()`

Resultado esperado:

- menor uso de CPU
- menor tempo de resposta do board
- melhor comportamento conforme o historico cresce

Estimativa:

- `1 a 2 dias`

## Fase 4 - Reduzir polling e melhorar estrategia de atualizacao

Status: `[x] Concluida`

Objetivo: diminuir pressao de leitura sem perder operacao em tempo util.

Mudancas:

- `[x]` Aumentar intervalo de polling do board
- `[x]` Aumentar intervalo de polling do detalhe
- `[x]` Aumentar intervalo de polling do salao
- `[x]` Usar invalidacao agressiva apenas apos mutacoes locais
- `[x]` Pausar polling quando a tela estiver em background, se aceitavel

Resultado esperado:

- menor numero de requests
- menor custo de render no cliente e no servidor

Estimativa:

- `0,5 dia`

## Fase 5 - Indices e ajustes SQLite

Status: `[x] Concluida`

Objetivo: melhorar o banco atual antes de trocar de tecnologia.

Mudancas:

- `[x]` Adicionar indices operacionais
- `[x]` Revisar queries de update mais quentes
- `[x]` Revisar queries de leitura mais quentes
- `[x]` Validar pragmas adequados ao ambiente local
- `[x]` Revisar estrategia de crescimento do arquivo SQLite
- `[x]` Revisar estrategia de uso de WAL

Resultado esperado:

- ganho incremental de I/O e lookup
- menor degradacao com volume crescente

Estimativa:

- `0,5 a 1 dia`

## Fase 6 - Reavaliacao com carga

Status: `[x] Concluida`

Objetivo: decidir com evidencia.

Executar novamente os cenarios da Fase 1 e comparar:

- `[x]` Medir p50 de leitura
- `[x]` Medir p95 de leitura
- `[x]` Medir p99 de leitura
- `[x]` Medir tempo medio de render do board
- `[x]` Medir throughput de mutacoes
- `[x]` Medir comportamento com multiplos clientes abertos

Saidas possiveis:

- `[x]` Concluir se SQLite otimizado ficou suficiente para o MVP/piloto
- `[x]` Concluir se SQLite ainda falha em concorrencia/crescimento
- `[x]` Concluir se o problema dominante passou a ser cliente/renderizacao

Artefatos:

- `[x]` Script reprodutivel em `scripts/benchmark-read-performance.mjs`
- `[x]` Relatorio salvo em `docs/read-performance-phase-6-report.md`
- `[x]` Saida bruta salva em `docs/artifacts/read-performance-phase-6.json`

Conclusao da fase:

- SQLite otimizado ficou suficiente para MVP/piloto ate o cenario de `1.000` pedidos seedados, com `p95` do board em `49,3 ms`, board visivel em `213,06 ms` e `p95` concorrente em `184,05 ms`
- No cenario de `5.000` pedidos seedados, o board subiu para `p95 210,6 ms`, o salao para `p95 160,6 ms` e o cenario com `6` clientes concorrentes subiu para `p95 702,53 ms`
- O detalhe de pedido permaneceu barato em todos os cenarios, com `p95 0,3 ms`, porque a leitura agora e focada por pedido
- O gargalo dominante no limite superior voltou a ser `servidor/leitura`, dividido entre leitura de repositorio e montagem do read model, nao apenas renderizacao de cliente
- Decisao pragmatica: manter SQLite para MVP/piloto controlado, mas nao tratar a stack atual como suficiente para crescimento continuo do historico sem nova rodada de otimizacao ou fase 7

Estimativa:

- `0,5 dia`

## Etapas Necessarias Antes ou Junto da Fase 7

Status: `[ ] Pendente`

Objetivo: registrar o que ainda precisa ser tratado alem da simples troca de banco.

Escopo adicional recomendado:

- `[x]` Separar pedidos ativos de historico no hot path operacional
- `[x]` Limitar board e salao a uma janela operacional curta ou apenas pedidos abertos
- `[x]` Definir estrategia de arquivamento para pedidos concluidos
- `[x]` Criar ou materializar um read model operacional proprio para board e salao
- `[x]` Atualizar esse read model nas mutacoes locais e nos eventos de sync
- `[x]` Revisar o contrato sincrono atual das portas de repositorio para futura conversao a `async`
- `[x]` Avaliar se o polling atual deve evoluir para invalidacao push, `SSE` ou `WebSocket` (decisao registrada na Fase 6.5)

Motivacao a partir da Fase 6:

- `[x]` O detalhe por pedido ficou barato e nao justifica migracao isolada
- `[x]` O board e o salao ainda escalam com o historico total
- `[x]` Em `5.000` pedidos, o custo relevante ficou dividido entre repositorio e montagem do read model
- `[x]` Portanto, trocar apenas SQLite por Postgres melhora parte do problema, mas nao elimina o custo estrutural de leitura

Decisao pratica:

1. priorizar janela ativa e/ou arquivamento
2. priorizar read model operacional proprio
3. migrar para Postgres se a expectativa operacional exigir mais concorrencia, throughput ou crescimento de historico

Implementado nesta etapa:

- board e salao agora pedem ao repositorio apenas agregados operacionais quando o adaptador suporta esse escopo
- o adaptador SQLite passou a considerar operacionais os pedidos atualizados desde o inicio do dia operacional ou com itens ainda nao prontos
- pedidos historicos prontos deixaram de pesar no hot path de board e salao
- detalhes por `orderId` continuam acessando o agregado completo, fora do corte operacional
- pedidos concluidos e antigos agora podem ser arquivados explicitamente por rota interna autenticada, saindo de `listOrderAggregates()` sem quebrar lookup direto por `orderId`
- board e salao agora podem ler uma projecao materializada por pedido em `operational_order_views`, evitando remontar o read model inteiro em cada request
- essa projecao e atualizada nas importacoes, mutacoes locais, upserts de provider state e no ciclo de excecoes de sync
- a revisao do contrato sincrono foi formalizada em `src/application/async-repository-contracts.ts`, com contratos promise-based paralelos para `ProductionRepository`, `CatalogMappingRepository` e `KitchenManagementRepository`
- `ProviderSyncRepository.runInTransaction()` foi identificado como o ponto de maior acoplamento ao modelo sincrono atual; o contrato revisado propoe `withTransaction(async work)` para a migracao futura, sem forcar essa troca no runtime SQLite atual
- testes em `src/application/async-repository-contracts.test.ts` agora travam essa revisao e evitam regressao silenciosa no desenho preparatorio da Fase 7

## Fase 6.5 - Push de atualizacao via SSE (independente de Postgres)

Status: `[x] Concluida`

Objetivo: trocar o polling por invalidacao push, reduzindo latencia de sincronismo entre cozinhas e eliminando requests ociosos, sem acoplar dominio/aplicacao ao transporte e sem depender da migracao de banco.

### Contexto que fundamenta a decisao

- O deploy atual e um processo Node unico e long-running (`output: "standalone"`, `node server.js`, `better-sqlite3` in-process). Nao e serverless/edge, entao SSE funciona sem infra extra e um `EventEmitter` em memoria basta como pub/sub. Sem necessidade de Redis ou broker.
- O trafego do KDS e quase todo servidor -> cliente. As acoes do cliente (iniciar preparo, marcar pronto, cancelar) sao pouco frequentes e ja trafegam por REST. Nao ha necessidade de canal bidirecional.
- Ja existe ponto natural de emissao: toda mutacao/sync passa por `refreshOperationalOrderView()` em `src/infrastructure/sqlite.ts`, e a projecao `operational_order_views` ja concentra o estado operacional.
- O polling ja foi relaxado na Fase 4 (board `10s`, detalhe `5s`, salao `15s`, pausado em background). Logo, esta fase e ganho de latencia e de trafego ocioso, nao correcao de gargalo agudo.

### Decisao

- Adotar `SSE`, nao `WebSocket`.
  - `SSE` e um `ReadableStream` em route handler do App Router; `WebSocket` exigiria custom server ou servico separado.
  - `EventSource` traz reconnect automatico e `Last-Event-ID` de graca.
  - O canal cliente -> servidor que o `WebSocket` oferece nao e necessario aqui.
- Usar o modelo "invalidation ping": o `SSE` transporta apenas um sinal leve (`board:dirty`, `order:<id>:dirty`, `salon:dirty`) e o cliente chama `invalidateQueries`. O payload continua vindo das rotas REST atuais.
  - Nao altera o contrato das rotas de leitura nem a materialized view.
  - Nao forca a conversao das portas sincronas para `async` (item mais caro/arriscado da Fase 7 fica desacoplado desta fase).
  - TanStack Query continua dono do cache; troca-se apenas o gatilho de timer para evento.

### Fluxo alvo

1. Mutacao local ou evento de sync atualiza a projecao via `refreshOperationalOrderView(orderId)`
2. Emissao de um evento no `EventEmitter` in-process (`board`, `order:<id>`, `salon`)
3. Route handler `GET /api/events` mantem o stream `SSE` por cliente e repassa o sinal
4. Cliente recebe o sinal e invalida a query correspondente no TanStack Query
5. A query invalidada refaz a leitura pela rota REST ja existente

### Mudancas

- `[x]` Criar um barramento de eventos in-process isolado (`src/application/operational-events.ts`) com interface propria, sem vazar detalhe de transporte
- `[x]` Emitir eventos a partir do ponto de atualizacao da projecao (`refreshOperationalOrderView` / `refreshOperationalOrderViews`)
- `[x]` Emitir eventos tambem no fluxo de webhook e na rota interna de sync (coberto pelo ponto unico de emissao, ja que ambos passam por `refreshOperationalOrderView`)
- `[x]` Criar route handler `GET /api/events` com `SSE` (heartbeat periodico e limpeza no `abort` da conexao)
- `[x]` Respeitar o mesmo controle de acesso/area das rotas de leitura no canal `SSE` (via `withAreaSession`)
- `[x]` Criar hook de cliente que assina o `SSE` e invalida `board`, `order:<id>` e `salon` no TanStack Query (`src/components/kds/use-operational-events.ts`, montado em board, salao e detalhe)
- `[x]` Reduzir o polling para fallback lento (`60s`) em vez de remover, garantindo resiliencia se o `SSE` cair
- `[x]` Manter pausa em background e reassinar ao voltar o foco (invalidacao no `visibilitychange` e reconnect automatico do `EventSource`)
- `[x]` Cobrir com teste o barramento de eventos, o formato `SSE` e a rota `GET /api/events` end-to-end

### Resultado esperado

- Latencia de sincronismo entre cozinhas cai de `ate 10-15s` para praticamente instantanea
- Queda expressiva de requests ociosos de polling
- Sem regressao no modelo de dados nem nas portas sincronas
- Fallback de polling elimina o risco de perda de sincronismo se o canal push falhar

### Ressalvas

- `SSE` mantem uma conexao viva por cliente. Com poucas telas de cozinha/salao e trivial; em cenario multi-instancia atras de load balancer o `EventEmitter` in-process deixa de bastar e exigiria um broker (fora do escopo atual).
- Esta fase nao reduz o custo estrutural de leitura sob historico grande. Ela e ortogonal a Postgres e pode ser executada antes, de forma independente.

### Relacao com a Fase 7

- Pode ser executada antes da Fase 7 e nao depende dela.
- Nao antecipa a conversao das portas para `async`; se a Fase 7 converter o fluxo, o barramento de eventos permanece valido por estar isolado do transporte de dados.

Estimativa:

- `0,5 a 1 dia`

## Fase 7 - Migracao para Postgres, se ainda necessaria

Status: `[ ] Pendente`

Objetivo: trocar o adaptador de persistencia sem acoplar dominio e aplicacao ao banco.

Escopo tecnico:

- `[ ]` Criar repositorio Postgres compativel com as portas atuais
- `[ ]` Definir estrategia de migrations
- `[ ]` Definir estrategia de seed
- `[ ]` Adaptar bootstrap local
- `[ ]` Adaptar Docker
- `[ ]` Ajustar testes de integracao
- `[ ]` Validar paridade funcional com SQLite

Ponto importante:

Como as interfaces de repositorio hoje sao sincronas, a migracao para Postgres deve muito provavelmente converter parte relevante do fluxo para `async`.

Impacto esperado:

- `src/application/ports.ts`
- implementacoes de servico que hoje assumem acesso sincrono
- rotas/pages que dependem desse fluxo
- testes unitarios e de integracao

Estimativa:

- migracao tecnica minima: `2 a 3 dias`
- migracao robusta com testes, seed e docker: `4 a 6 dias`

## Ordem Recomendada de Execucao

1. Fase 1 - Instrumentacao e baseline
2. Fase 2 - Tirar sync externo do caminho de leitura
3. Fase 3 - Reescrever agregacao operacional
4. Fase 4 - Reduzir polling
5. Fase 5 - Indices e ajustes SQLite
6. Fase 6 - Reavaliacao com carga
7. Fase 6.5 - Push de atualizacao via SSE, independente de Postgres
8. Fase 7 - Migrar para Postgres apenas se a evidencia justificar

## Estimativa Consolidada

Para resolver o problema com maior chance de impacto real:

- otimizacao mantendo SQLite: `3 a 5 dias`

Para migrar depois com mais seguranca:

- Postgres apos otimizar: `4 a 6 dias`

Para fazer tudo em um unico pacote:

- performance + migracao Postgres + validacao: `6 a 10 dias`

## Criterios de Aceite da Fase de Performance

- board responde de forma consistente sob carga representativa
- navegacao entre board e detalhe deixa de bloquear por reconciliacao externa
- historico antigo deixa de impactar fortemente pedidos ativos
- mutacoes continuam refletindo no board com sincronismo aceitavel
- p95 das leituras operacionais fica dentro do alvo definido no baseline

## Riscos

- migrar para Postgres antes de corrigir o hot path pode trocar o banco e manter a lentidao
- reduzir polling sem invalidacao correta pode piorar sensacao de sincronismo
- manter refresh externo em leitura mascara qualquer ganho de banco
- converter portas sincronas para assincronas impacta grande parte do projeto

## Recomendacao Final

Nao tratar a migracao para Postgres como primeira resposta.

O caminho mais seguro e de melhor custo-beneficio para este projeto e:

1. otimizar leitura e polling com SQLite
2. medir novamente com carga realista
3. aprovar Postgres apenas se o gargalo restante for de concorrencia e persistencia, e nao de arquitetura de leitura
