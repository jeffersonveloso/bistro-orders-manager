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

- `src/infrastructure/runtime-provider-sync-refresh.ts`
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

Status: `[ ] Pendente`

Objetivo: separar navegacao operacional de sincronizacao externa.

Mudancas:

- `[ ]` Remover `maybeRefreshRuntimeProviderSync()` das rotas de leitura
- `[ ]` Remover `maybeRefreshRuntimeProviderSync()` das paginas de leitura
- `[ ]` Manter sincronizacao via webhook
- `[ ]` Manter sincronizacao via rota interna autenticada
- `[ ]` Definir execucao por job agendado
- `[ ]` Avaliar refresh manual no board via botao explicito

Resultado esperado:

- queda imediata de latencia perceptivel
- menor variacao de resposta entre requests

Estimativa:

- `0,5 a 1 dia`

## Fase 3 - Reescrever agregacao operacional

Status: `[ ] Pendente`

Objetivo: parar de recalcular o mundo inteiro a cada leitura.

Mudancas:

- `[ ]` Trocar `listOrderAggregates()` por montagem indexada em memoria com `Map`
- `[ ]` Agrupar `tickets` e `items` por `orderId` em uma unica passada
- `[ ]` Criar mapa auxiliar por `orderId`
- `[ ]` Criar mapa auxiliar por `kitchenId`
- `[ ]` Criar mapa auxiliar por `externalOrderId`
- `[ ]` Reduzir `find/filter` repetidos em `getDashboardData()`
- `[ ]` Reduzir `find/filter` repetidos em `buildSalonSummary()`

Resultado esperado:

- menor uso de CPU
- menor tempo de resposta do board
- melhor comportamento conforme o historico cresce

Estimativa:

- `1 a 2 dias`

## Fase 4 - Reduzir polling e melhorar estrategia de atualizacao

Status: `[ ] Pendente`

Objetivo: diminuir pressao de leitura sem perder operacao em tempo util.

Mudancas:

- `[ ]` Aumentar intervalo de polling do board
- `[ ]` Aumentar intervalo de polling do detalhe
- `[ ]` Aumentar intervalo de polling do salao
- `[ ]` Usar invalidacao agressiva apenas apos mutacoes locais
- `[ ]` Pausar polling quando a tela estiver em background, se aceitavel

Resultado esperado:

- menor numero de requests
- menor custo de render no cliente e no servidor

Estimativa:

- `0,5 dia`

## Fase 5 - Indices e ajustes SQLite

Status: `[ ] Pendente`

Objetivo: melhorar o banco atual antes de trocar de tecnologia.

Mudancas:

- `[ ]` Adicionar indices operacionais
- `[ ]` Revisar queries de update mais quentes
- `[ ]` Revisar queries de leitura mais quentes
- `[ ]` Validar pragmas adequados ao ambiente local
- `[ ]` Revisar estrategia de crescimento do arquivo SQLite
- `[ ]` Revisar estrategia de uso de WAL

Resultado esperado:

- ganho incremental de I/O e lookup
- menor degradacao com volume crescente

Estimativa:

- `0,5 a 1 dia`

## Fase 6 - Reavaliacao com carga

Status: `[ ] Pendente`

Objetivo: decidir com evidencia.

Executar novamente os cenarios da Fase 1 e comparar:

- `[ ]` Medir p50 de leitura
- `[ ]` Medir p95 de leitura
- `[ ]` Medir p99 de leitura
- `[ ]` Medir tempo medio de render do board
- `[ ]` Medir throughput de mutacoes
- `[ ]` Medir comportamento com multiplos clientes abertos

Saidas possiveis:

- `[ ]` Concluir se SQLite otimizado ficou suficiente para o MVP/piloto
- `[ ]` Concluir se SQLite ainda falha em concorrencia/crescimento
- `[ ]` Concluir se o problema dominante passou a ser cliente/renderizacao

Estimativa:

- `0,5 dia`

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
7. Fase 7 - Migrar para Postgres apenas se a evidencia justificar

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
