# 船模缓冲池的液体来源比例与订单兑现（Node.js 设备接入与接收项目）

色水为合成标记；充分混合只有 mixed 现场报告适用。`true` 对所列时段有效。质量与份额为合成数。已出水和尚未确认的出水量分别报告。red/clear 是来源，不是有害物质。未较早确证混合时可保留比例区间；若后来确认 [3,6] 一直充分混合，报告适用于区间内相同池中确认的出水。

本仓库在资料检查入口 `inspect-inputs.mjs` 之上，提供完整的 **设备接入 → 台账接收 → 约束分配 → 收单核对 → 承诺溯源** 项目（零外部依赖，Node.js 22 ESM）。

- 结论与推导见 [`docs/分析结论.md`](docs/分析结论.md)（含 `inputs/case.json` 的精确答案）。
- 测试：`npm test`（47 个用例，覆盖精确有理求解、守恒、混合收窄、断连预留、争议记录、网关与 CLI）。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。

## 演练命令

```sh
#  canonical 案例：中文分析报告 / JSON / 承诺溯源
node drill.mjs analyze inputs/case.json
node drill.mjs analyze inputs/case.json --json
node drill.mjs trace   inputs/case.json A
node drill.mjs trace   inputs/case.json B --json

# 本地模拟流量盒回放（canonical 会从 case 合成设备报告）
node drill.mjs simulate inputs/case.json

# 断连少一半：预留“已实收但来源未落实”的 3 单位份额
node drill.mjs simulate scenarios/disconnect.json

# 接入新池 / 新订单 / 模拟报告的富方言示例
node drill.mjs analyze scenarios/new-pool.json

# 把可保留的独立哈希链记录写到目录
node drill.mjs analyze inputs/case.json --records records
node drill.mjs simulate scenarios/disconnect.json --records records

# 设备接入 HTTP 网关
node drill.mjs serve --port 8787 --case inputs/case.json
```

`package.json` 也提供脚本：`npm run analyze`、`npm run demo`、`npm run disconnect`、
`npm run new-pool`、`npm run serve`、`npm run inspect`。

## HTTP 设备接入网关

`node drill.mjs serve` 后：

| 方法与路径 | 作用 |
| --- | --- |
| `GET /health` | 存活与记录链状态 |
| `GET /api/analysis` | 当前场景的完整分析报告（JSON） |
| `GET /api/records` | 只追加的独立记录、订单台账、争议、预留 |
| `POST /api/events` | 接收时间线事件（case DSL 数组或对象），如 `["mixReport",true,[3,6]]` |
| `POST /api/reports` | 接收流量盒报告：累计进出、`route` 真正通路、`mix` 搅拌状态、`sample.span` 样本区间、`gap` 断连段 |
| `POST /api/pools` | 接入新池 `{id, sources:[{id,amount,purity}]}` |
| `POST /api/orders` | 接入新订单 `{id,poolId,size,minRed}` |
| `POST /api/plan` | 计算分配 `{mode:"contract"|"actual", policy, overrides}` |

示例：

```sh
curl -s localhost:8787/health
curl -s -X POST localhost:8787/api/reports -H 'content-type: application/json' -d '{
  "deviceId":"fb-out-B","kind":"outlet","poolId":"main","orderId":"B",
  "route":"right","cumulative":[6,6],"sample":{"span":[5,6]}}'
curl -s -X POST localhost:8787/api/pools -H 'content-type: application/json' -d '{
  "id":"X","sources":[{"id":"red","amount":3,"purity":1}]}'
```

## 资料格式

- `inputs/case.json`：离线演练主案例（任务给定方言：`inlets/orders/mixed/outA/events/outlets/control`）。
- `scenarios/disconnect.json`：断连半读 + 预留份额的模拟设备脚本（`deviceScript` 由 `src/devices.mjs` 驱动）。
- `scenarios/new-pool.json`：富方言（`pools[]`、`orders[]`、`reports[]`）演示新池、新订单与模拟报告接入。
- 检查入口只检查文件和 JSON 外层格式；领域校验与归一化在 `src/model.mjs`。

## 领域规则的实现位置

| 要求 | 模块 |
| --- | --- |
| 精确分数 / 区间（`2/3`、`[4,6]`） | `src/rational.mjs`、`src/interval.mjs`（BigInt 有理数） |
| 线性守恒 / 可证范围 / 联合承诺可行性 | `src/solver.mjs`（Fourier–Motzkin 精确投影）、`src/allocate.mjs` |
| 资料归一化、新池/新订单/报告接入 | `src/model.mjs` |
| 先受理后实收、锁定批、争议、哈希链独立记录、断连预留 | `src/ledger.mjs` |
| 本地模拟流量盒（累计/通路/搅拌/样本/半读断连） | `src/devices.mjs` |
| 报告编排、时间线候选收窄、控制项与新池反事实 | `src/analyze.mjs` |
| 承诺 → 进出水 → 证据范围溯源 | `src/trace.mjs`、`src/render.mjs` |
| HTTP 设备接入与接收 | `src/gateway.mjs`、`drill.mjs` |
| 库入口 | `src/index.mjs` |

核心语义：

1. **联合守恒**：多个批次的可能比例在同一库存多面体上同时求解；最低红量需求之和
   超过红源时，两项承诺不可能同时兑现（主案例 `4+3=7 > 6`）。
2. **混合证据是有条件的**：只有 `mixReport=true` 且其区间在同一池内包含某出批的
   样本区间，才施加“共同比例”约束；`unknown` 或未覆盖时保留宽区间，不假定均匀，
   也不假定哪股水先出。
3. **时间不可改写**：已实收的批次数量锁定；后来的搅拌读数只能收窄其组成范围，
   不能把已送走的量划给后来订单；只有未发订单的去向可通过优先级计划或
   `overrides` 调整。
4. **断连预留**：少读段对应“已实收但来源未落实”的份额单独挂账（如断连案例的 3），
   不分配给来源或订单，并在范围求解中作为组成未知子批。
5. **争议与独立记录**：实收不足/超出约定、实收与计量范围冲突、先收后受理等都会
   生成争议证据；全部台账记录构成可导出的 sha256 哈希链。
6. **多池隔离**：每个池是独立守恒域；新池只有在显式接入并打通通路后才可向订单
   分配（主案例控制项 X 的反事实使 B 的 `3/4` 转为可行）。

## 测试

```sh
npm test
# 或单文件：node --test canonical-case.test.mjs
```

测试文件：`rational.test.mjs`、`solver.test.mjs`、`canonical-case.test.mjs`、
`scenarios.test.mjs`、`planner.test.mjs`、`gateway.test.mjs`、`cli.test.mjs`、
以及既有 `inspect-inputs.test.mjs`。
