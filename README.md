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
