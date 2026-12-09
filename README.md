# 巡映字幕交班台

离线核对合成的字幕与巡映场次，生成可复算的放映包。项目不含真实影片或其字幕。需要 Node.js 22 和锁定的 TypeScript 构建工具。

```sh
npm ci
npm run build
npm test
npm run acceptance
```

## 制作与检查材料

```sh
npm start -- author --script samples/script.json --output /tmp/our-show.vtt
```

把上一步结果里的 `asset` 对象保存为字幕身份证明文件（例如 `/tmp/track.json`）。后续命令用它核对原件大小、摘要、影片、语种和版本。可以用 `script` 把完整字幕导回可编辑的 JSON。

```sh
npm start -- compare --file /tmp/our-show.vtt --track /tmp/track.json --widths 1,127,4096
npm start -- quality --file /tmp/our-show.vtt --track /tmp/track.json --registry samples/registry.json --show First
npm start -- deliver --file /tmp/our-show.vtt --track /tmp/track.json --registry samples/registry.json --show First --output /tmp/delivery.json
npm start -- verify --file /tmp/our-show.vtt --track /tmp/track.json --registry samples/registry.json --show First --delivery /tmp/delivery.json
```

## 输入格式

每个原件是一个 UTF-8 WebVTT 子集。开头签名之后需要一行空白，句首字幕编号可以省略。时标用毫秒，可使用 `line` 和 `align`，行内显示支持 b、i 和 u。允许 LF 和 CRLF，每条字幕的时间范围采用半开边界。NOTE 可阅读但不进入放映内容。项目保留原始字节区间，播放展示的文字已经解开实体并按 NFC 规范化。

访问时标有影片相对值和由场次登记推算的绝对值。分配的静默范围切掉相交部分，剩余的片段仍按场地规则复核。影片长度、最大行数、字符宽度、最短间隔与阅读速度均从现场登记读取。宽度按用户可见文字单元计算。坏文件可在 `inspect --partial yes` 下看已闭合的前缀，用于排查。材料整体未通过时不能生成放映包。

`preview`、`blackout` 和 `density` 用于班前检查；`show-diff` 比较同一影片在两个场地的实际变化，`variants` 对比同一语种的两个独立字幕版本。通过 `evidence --cue` 可核对完整原件和原字节，`locate` 可以根据字节范围找到字幕条。 `library` 扫描同目录素材并给出逐场反馈。 `circuit` 和 `agenda` 分别核对现场岗位排期及复查标记。

`release` 按指定场次列表逐场查资格，支持全部一起交付或独立可交付方式，由 `release-check` 对账。报告和放映包只写新路径。回执摘要用来复算内容一致性，不能用作身份认证。

## 交班候补与主轨切回

`handover` 处理“同一影片、不同乡镇拿到不同语言文件，主轨迟到时启用授权备用字幕”的交班场景。交接材料是 `samples/handover/manifest.json`：登记批次编号、影片与语种、预定主轨 `primary` 和允许候补 `alternates`；每个条目带完整轨道身份（`film/language/version/digest/size`，即 `author` 产出的 `asset`）与适用范围 `scope`（`venues` 场地编号、`regions` 语言区域简码、`places` 特定地名词）。相同 `label` 或文件名不等于同一个本地译制：归集只认完整身份与原件 SHA-256。

文件声明是同批到达记录 `samples/handover/batch.json`：每条声明含编号 `id`、授权条目 `entry`、清单同目录内的 `.vtt` 文件名 `file` 和轨道身份 `track`。声明按给定顺序、倒序或交错到达都得到同一份结果；只有“声明字段完整 + 原件大小/摘要相符 + WebVTT 完整闭合”的条目才增加可用候补。截断、摘要不符、身份冲突、引用未知条目和读取失败都以 `declarations` 与逐场 `reasons` 保留拒绝代码，不中断整份清单。

```sh
npm start -- handover --registry samples/registry.json --handover samples/handover/manifest.json \
  --batch samples/handover/batch.json --request samples/handover/request.json --output /tmp/handover.json
npm start -- handover-check --registry samples/registry.json --handover samples/handover/manifest.json \
  --batch samples/handover/batch.json --request samples/handover/request.json --receipt /tmp/handover.json
```

`--request` 复用 `release` 的切分格式 `{label,shows,policy}`，可在不同场次切分下重算；省略时取登记中该影片与语种的全部场次。报告对每场给出 `claimed`（已领用冻结）、`primary`（预定主轨合格）、`alternate`（选用候补）或 `blocked`，并附选定条目、全部合格选项、同一套 `quality` 复核结果、片内时段覆盖与封签；`items` 是给临场组的一份明确清单，`review` 是带理由的拒绝清单，`held` 与 `switchable` 分别列出已领用场和可切回场。两条候补都覆盖节目时段时，排序优先承载了 `scope.places` 中且正文确实出现的地名词、适用场地更窄的本地化候补；场地或语言区域不匹配的候补不会被选中（例如只授权 `village` 的地名词候补不会用于 `school`）。

领用通过 `claim` 冻结一条不可变证据，输出为新的台账路径：记录领用编号、场次、条目与角色、标签、实际来源文件名、完整轨道身份、登记摘要和 `delivery` 放映回执封签；同一场次重复领用、重复编号或重复序号都会被拒绝。

```sh
npm start -- claim --registry samples/registry.json --handover samples/handover/manifest.json \
  --batch samples/handover/batch.json --show First --entry alt-place \
  --claim-id claim-first --output /tmp/ledger.json
npm start -- claim-check --registry samples/registry.json --handover samples/handover/manifest.json \
  --claim /tmp/ledger.json --show First \
  --file samples/handover/placeKm.vtt --track samples/handover/placeKm.track.json
```

`claim-check` 用重新读取并验过摘要的实际原件复查三件事：同一套场地质量资格、放映回执内容复算（`proofMatches`）、实际接收来源身份；结论为 `confirmed`、`review`（质量问题）或 `evidence_mismatch`（回执不一致），身份或登记被篡改则按协议错误退出。

主轨后来到达时，把含新声明的批次与旧台账一起交给 `handover` 重算：已领用场次保持 `claimed` 和原证据，绝不自动切回；只有未交付且主轨通过同样质量复核的场次出现在 `switchable`。`switch`（别名 `cutover`）把这些场次的主轨领用追加写成新台账，旧台账文件保持不动；`handover-check` 的别名是 `handoff-check`，`handover` 的别名是 `handoff`。`samples/handover/` 下的样例材料（主轨、地名词候补、多场地候补、截断候补、两批声明和一份冻结台账）可用 `npm run samples:handover` 重新生成。
