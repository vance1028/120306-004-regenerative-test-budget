# 园区再生制动台的回馈余量与试验准入

## 现场资料

meters 的 powerSigned 仅在 directional 端有方向，旧端 total 只给模值。sinks 的 connect 是实物分组，reserve 是当前保留，released 由现场端确认。trials 的 phases 指是否可单独提交，budget 为合成吸收点。

g1 与 g2 是不同接线，装置 s1 不能同时用于两组。deliveries 的已收表示实际交给实验人员的结果片。只读模值的旧端无符号；方向可信度受实际接线与支路唯一性限制。

不同组的采样不能用于替代另一组的停靠保留。台架合同允许进入中止阶段前提出独立场地复测，同时保留实际开始的结果片。

## 终端联调

使用 Node.js 24。现场资料为合成数据，多个本机设备进程可用不同的 JSON 来件运行。默认端口由系统分配，启动时输出 port，可在资料路径后另传端口。

    node tools/device.mjs inputs.json
    npm test

以 GET /feed 读取来件，stream 是文件的顶层数组名。offset 表示已读条数，limit 表示本页上限，本机返回 stream、records、next、end。重复读取同一偏移会得到相同来件，偏移不代表业务时刻或设备序号。

向 POST /inbox 发送包含 id、payload 的 JSON 对象，可看到程序原样记录所收到的来件，并返回 HTTP 202 和同一 id。收讫只证明报文进入设备端，业务动作与外部物证由对应的来件确认。

## 台架接入与试验准入服务

纯 Node.js、无外部依赖，只在本机合成终端上验证，不控制供电或机械设备。

    src/protocol.mjs   终端协议：/feed 分页拉取（offset 仅游标）、/inbox 收讫投递
    src/timeline.mjs   接线区间（半开 [start,end)）、移动窗口、三类物证归并
    src/meters.mjs     仪表来件判定：方向计量 / 唯一负载模值 / 共享支路 / 越线 / 跨班缓存
    src/ledger.mjs     共享装置容量账：总额、已核实吸收、保留份额、释放结算、幂等
    src/trials.mjs     试验状态机：申请、准入、分段中止/恢复、批次确认、复测、停止视图
    src/service.mjs    准入编排：接线/移动/容量一次性裁决，报告与现场停止视图
    tools/bench.mjs    接入 CLI（目标可为设备 URL 或资料 JSON 路径）

    node tools/bench.mjs inputs.json scenario                      # 全生命周期走查
    node tools/bench.mjs inputs.json report                        # 容量账/判定/物证/移动窗口
    node tools/bench.mjs http://127.0.0.1:PORT decide b \
        --sink s1 --demand 4 --at 18 --boot u6 [--post]            # 准入裁决，--post 同步投递收件箱
    node tools/bench.mjs inputs.json suspend b --phase regenerate --at 19
    node tools/bench.mjs inputs.json resume  b --phase regenerate --at 19 --boot u6
    node tools/bench.mjs inputs.json confirm b regenerate m3       # 确认实际回馈批次
    node tools/bench.mjs inputs.json stop-view a                   # 现场停止后查看可提交性

### 规则落点

- **剩余吸收额许可，份额不被未知方向总量重复支配**：旧端模值在共享支路上判 `reject:unsigned-shared`，
  永不进账；容量口径固定为 `可用 = 总额 - 已核实吸收 - 保留份额`（`ledger.mjs`）。
- **旧台只在唯一方向负载段对应组测量**：按接线区间统计支路上的台，区间内还有别的台即拒绝（`meters.mjs`）；
  结构可归属的模值还要经试验批次确认才入账（`trials.confirmBatch`）。
- **新台切换装置后的缓存补齐**：boot 在首次有效采样时绑定物理台（unit+group）与组，
  同 boot 换组补报判 `reject:stale-epoch`，上一班余量不会算给新组。
- **已开始试验的停靠承诺**：准入即建带 boot 围栏的租约，分段中止/失联期间保留份额不被抢用；
  恢复与中止核对围栏，不符即 `FENCE_MISMATCH`；完成或整试验中止才释放租约。
- **部分结果先发**：`separable` 阶段或已 `received` 的结果片可独立提交，其余仍占额度，停止视图逐段标注。
- **连续回馈容量无法保证**：非可分计划在额度不足时判 `CONTINUOUS_NO_GUARANTEE`，只能等实测或换独立负载；
  可分计划按 `INSUFFICIENT_CAPACITY` 逐段处理。
- **管理员移动共享装置**：`move-request`（t13）到 `connect`（t17）之间新回馈试验一律拒绝
  （`SINK_NOT_CONNECTED`），只用自身负载（group=null）的试验照常准入；实际接好后才放行。
- **三类物证区分**：`meter-reset`（同物理台 boot 变化，不动接线与容量）、`rewiring`（connect/区间变化）、
  `absorption`（released，值班员核对，结算保留：带 amount 部分转已核实、其余归还；无 amount 整体归还）。
- **申请不等于实际回馈**：`requested` 只在中心可见、不持容量；`admitted` 才建租约，实际能量以批次确认为准。
