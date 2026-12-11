# 分层贴纸套件工作台

供馆校工作台验收一套虚构的分层贴纸。分装材料可以来自不同的批次，只有实际收到的原件和工作台版号匹配，再核对部件位置、上下层支撑与试贴时的动作，才可出具交接凭据。

使用 `npm run build` 编译，`npm test` 运行测试，`npm run acceptance` 复核一次从收件、拼装到凭据查阅的流程。编译后使用 `node dist/src/main.js help` 查看所有命令。功能使用合成图层和本地文件。

## 来件和工作台

`pack` 从描述文件生成层文件，`inspect` 可查版号、层次和部件。每层的描述包含 edition、layer 和 pieces。部件包含 id、x、y、width、height 和 under，第一层没有下方支撑件时 under 为 0。工作台说明含 edition、width、height 及分层 required，标明必须拼装的部件号。

到件清单的每项有 serial、claimedLayer、claimedEdition、file。`inventory` 区分正确到件、内容冲突、旧版和缺件。`pack-lot` 将原件按目录装箱，`lot` 对照目录和实际字节。目录完整但来件未收全时，已完成原件和截断原件的范围分别列出。

## 试贴和复检

`trial` 根据工作台、原件和试贴动作回查是否能拼装。试贴依次登记 index、participant、kind、layer、piece 和 fingerprint。kind 为 place、review 或 remove。试贴采用的原件应与本轮选择一致。部件撤下后重新安装，需要新的复检。`rework` 可查导致其他层暂时无法继续的上游缺件。

`issue` 仅签发已完成的试贴凭据。`verify` 独立打开并复算。用 `area` 查验这些部件的原始覆盖，用 `surface` 查看试贴成品的实际最上层，用 `pick` 查位置下的部件。用 `compare` 或 `review-change` 对比新旧版。每版的实际来件与试贴都独立保留。

## 跨站复检

独立复检时，记录核查的人、对应的试贴动作及层原件。复检单的 checkedIndex 指向试贴日志里的某一次 review 动作，`determination`（可选）可钉住签发时的整轮试贴摘要。

`reinspect` 可一次接收多份复检文件，按送达顺序合并。每份文件可以是一段复检单数组，也可以包成 `{station, notes}`；来源标记也可用 `--station north=notes.json` 指定。结果里：

- `rows` 是逐件结论；`sendable` 列出可发出的部件，`withheld` 列出扣留的部件；
- `findings` 保留每一份材料的效力：`current` 可用于本次展示，`superseded` 只证明签发它的那一次试贴，`foreign` 与本轮对不上，`conflict` 是同名冲突，`duplicate` 是重复送达；
- `conflicts` 按单号汇总同名冲突，`sides` 保留每一份材料的来源、动作和结论，`touches` 列出受影响的部件；冲突双方都不会被采用，相关部件转为扣留；
- `batches` 按来源列出采用、较早和丢弃的单号，`damage` 报告每个损坏文件的字节范围（offset、received、lost）。

复检文件的末尾损坏不影响已经完整写出的复检单；损坏范围单独报告，其他文件照常核对。同名冲突与送达顺序无关：先到后到得到相同的逐件结论，两份材料都保留。

## 发出展示件

`send-show` 只放行整件都已独立复检的展示材料，任一站点资格不足就整包退回；`send-parts` 允许只发出确有依据的部件，资格不足的站点只跳过该站，其他站点照常发件（所有站点都不足时才整包退回）。两个命令都接收清单，每项含 station、receipt 和 notes（文件路径或路径数组），返回实际发出的 `stations` 和被跳过的 `omitted`。

`receive-show` 可以按接收点打开交接件并独立复算。新版交接件（KDX2）内嵌每个站点的原始复检文件，接收端可重新核对结论、同名冲突和损坏范围；旧版交接件（KDX1）仍按原来的四项结论摘要回读，已交接的签发范围不会因新版功能而失效。摘要校验用于发现来件变化。
