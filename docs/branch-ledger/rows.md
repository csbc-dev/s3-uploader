# 分岐台帳の全行: s3-uploader v0.3.0

[結果と対応](README.md)の元になった台帳である。書いてあるのは v0.3.0(3b45b85)の動きで、いまの動きではない。

- 154 行は、README だけを読んで書き、ソースを開く前に固定した。最後の 5 行(X)は、実装を読んで足したもので、数字には含めていない。
- 固定時: 「黙」は README に答えがない行、「根拠」は答えがある行。
- 判定: 「食い違い」「文書内の食い違い」「未決」が当たり。「実装だけ」は、README にはないが、実装が筋の通った動きを決めている行。
- 確かめ方: 動かした 99 行、読んだだけ 54 行、見ていない 1 行(154 行のうち)。
- 項目: README.md の項目番号。対応: 当たりをどこで閉じたか。

| ID | 出どころ | README の節 | 条件が成り立たない側 | 固定時 | 判定 | 重さ | v0.3.0 で分かったこと | 確かめ方 | 項目 | 対応 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| F01 | 自由 | Quick Start 2 / file | file を選ばずに upload() / trigger=true したら | 黙 | 実装だけ | — | error を 1 回出して拒否 | 動かした | — | — |
| F02 | 自由 | attributes key | file が名前のない Blob で、key も無いとき、キーは何になるか | 黙 | 実装だけ | — | upload-&lt;ミリ秒> になる | 動かした | — | — |
| F03 | 自由 | attributes key | 同じキー(同じファイル名)の object がすでに S3 にあるとき(上書き・拒否・別名) | 黙 | 未決 | 高 | 黙って上書きする | 動かした | H5 | 文書、設定を追加 |
| F04 | 自由 | JS-only key(dual-role) | key を指定せず 2 回続けて別のファイルを送ると、2 回目のキーは何か(前回の解決済みキーが残るか) | 黙 | 実装だけ | — | 2 回目は新しいファイル名になる | 動かした | — | — |
| F05 | 自由 | JS-only key(dual-role) | key 属性を指定したまま 2 回目を送ると、同じキーに上書きするか | 黙 | 未決 | 高 | F03 と同じ | 読んだ | H5 | 文書、設定を追加 |
| F06 | 自由 | attributes prefix | prefix の末尾に / が無いとき、キーはどう連結されるか | 黙 | 実装だけ | — | / を補う。prefix="img-" は img-/image.jpg になる | 動かした | — | — |
| F07 | 自由 | attributes bucket | サーバが bucket を設定済みで、要素に bucket 属性が無いとき、サーバの値が残るか | 根拠 | 文書どおり | — | — | 動かした | — | — |
| F08 | 自由 | attributes bucket | サーバが bucket を設定済みで、要素も bucket を指定したら、どちらが勝つか | 黙 | ほかの文書だけ | — | 要素が勝つ。examples/server の文書だけが危険と書く | 動かした | — | — |
| F09 | 自由 | attributes prefix | サーバが prefix を設定済みで、要素も prefix を指定したら、どちらが勝つか | 黙 | ほかの文書だけ | — | 要素が勝つ。examples/server の文書だけが危険と書く | 動かした | — | — |
| F10 | 自由 | state completed | 前回 completed=true の後、次の upload を始めたら completed / url / etag / progress / error は戻るか | 黙 | 実装だけ | — | url のほかは開始時に戻る | 動かした | — | — |
| F11 | 自由 | state url | 前回の url が残ったまま次が失敗したら、url は古い値のままか | 黙 | 未決 | 低 | Core 側で失敗すると、key は新しく url は前回のまま | 動かした | L1 | コード |
| F12 | 自由 | state loading | post-process の実行中、loading / uploading はどちらか | 黙 | 食い違い | 低 | hook の実行中も uploading は true | 動かした | L2 | 文書 |
| F13 | 自由 | state progress | phase に何が入るか(取りうる値) | 黙 | 実装だけ | — | idle / signing / uploading / completing / done(types.ts) | 読んだ | — | — |
| F14 | 自由 | state progress | PUT を再試行したら progress.loaded は戻るか | 黙 | 実装だけ | — | 戻る | 読んだ | — | — |
| F15 | 自由 | JS-only trigger | upload が失敗したとき trigger は false に戻るか | 黙 | 実装だけ | — | 戻る | 動かした | — | — |
| F16 | 自由 | JS-only trigger | 進行中に trigger=false を入れたら(止まるか、無視か) | 黙 | 実装だけ | — | 無視する | 動かした | — | — |
| F17 | 自由 | JS-only upload | 進行中に upload() を呼ぶと | 根拠 | 文書どおり | — | — | 読んだ | — | — |
| F18 | 自由 | JS-only file | 進行中に file を差し替えると | 根拠 | 文書どおり | — | — | 読んだ | — | — |
| F19 | 自由 | JS-only abort | 進行中でないときに abort() を呼ぶと | 黙 | 実装だけ | — | 完了後の結果(url, completed)を消す | 動かした | — | — |
| F20 | 自由 | JS-only abort / Error types | 利用者の abort() は失敗か。s3-uploader:error を出すか | 黙 | 実装だけ | — | 「upload aborted.」を error として 1 回出す | 動かした | — | — |
| F21 | 自由 | JS-only abort | abort() の後 loading / uploading / progress はどうなるか | 黙 | 実装だけ | — | idle に戻る | 動かした | — | — |
| F22 | 自由 | JS-only abort | 単発 PUT で S3 がすでに受け取っていた場合、abort() 後に object は残るか | 黙 | 未決 | 中 | 残る | 動かした | M3 | コード、文書 |
| F23 | 自由 | Multipart sizing | size がしきい値ちょうどのとき | 根拠 | 文書どおり | — | — | 読んだ | — | — |
| F24 | 自由 | Retry | 再試行を使い切ったら multipart は片付けられるか | 黙 | 実装だけ | — | abortMultipart を呼ぶ | 動かした | — | — |
| F25 | 自由 | Retry | 1 パートが諦めたら、並行中のほかのパートは止まるか | 黙 | 未決 | 中 | 止めない。並行中の全パートが終わるまで失敗を伝えない | 動かした | M9 | コード、設定を追加 |
| F26 | 自由 | Retry | 429 / 503 に Retry-After が付いていたら従うか | 黙 | 実装だけ | — | 従わない(Retry-After: 10 でも 325 ms で再送) | 動かした | — | — |
| F27 | 自由 | Retry | サーバ側の Initiate / Complete / Abort の fetch が 5xx や通信エラーになったら再試行するか | 黙 | 未決 | 中 | 再試行しない。Complete が 1 回 503 になると全パートを破棄 | 動かした | M2 | コード |
| F28 | 自由 | Multipart URL lifetime | 403 で署名し直した後の 403 は | 根拠 | 文書どおり | — | — | 読んだ | — | — |
| F29 | 自由 | Multipart URL lifetime | バックオフ中に期限が近づいたとき、2 回目以降の PUT の前にも署名し直すか | 根拠 | 文書どおり | — | — | 動かした | — | — |
| F30 | 自由 | Multipart URL lifetime | 署名し直しの RPC 自体が失敗したら | 黙 | 実装だけ | — | 通信エラー扱いで再試行し、最後に片付ける | 動かした | — | — |
| F31 | 自由 | Single-PUT lifetime | 単発 PUT の URL が期限切れなら | 根拠 | 文書どおり | — | — | 読んだ | — | — |
| F32 | 自由 | Presigned URL TTL | key を保存して requestDownload(key) に渡す。state の key は prefix 込みか。渡すと prefix が 2 重にならないか | 黙 | 未決 | 中 | key に prefix は入らない。同じ prefix の Core でしか引けない | 動かした | M8 | コード |
| F33 | 自由 | Post-process | hook が受け取る ctx の key は prefix 込みか。deleteObject(key) に渡して同じ object を指すか | 黙 | 未決 | 中 | 入らない。ctx に prefix の欄もない | 動かした | M8 | コード |
| F34 | 自由 | Post-process | fatal hook が投げたら | 根拠 | 文書どおり | — | — | 動かした | — | — |
| F35 | 自由 | Post-process | non-fatal hook が投げたら | 根拠 | 文書どおり | — | — | 読んだ | — | — |
| F36 | 自由 | Post-process | hook が Error でないものを投げたら | 根拠 | 文書どおり | — | — | 読んだ | — | — |
| F37 | 自由 | Post-process | hook が全部成功した後、GET の署名に失敗したら(DB には入った) | 黙 | 未決 | 低 | 失敗と伝わるが、hook(DB)は済んでいる | 動かした | L3 | 文書 |
| F38 | 自由 | Post-process | 同じ hook を 2 回登録したら / 外すには | 黙 | 実装だけ | — | 2 回走る。戻り値が解除関数 | 動かした | — | — |
| F39 | 自由 | ETag | 2xx で ETag が見えないとき | 根拠 | 文書どおり | — | — | 動かした | — | — |
| F40 | 自由 | ETag | MissingEtagError のとき、単発で S3 に入った object はどうなるか | 黙 | 未決 | 低 | S3 に残る | 動かした | L4 | 文書 |
| F41 | 自由 | S3-compatible | CompleteMultipartUpload が 200 で本文に &lt;Error> を返したら | 黙 | 実装だけ | — | &lt;Error> を見て失敗にする | 読んだ | — | — |
| F42 | 自由 | Install / Quick Start 1 | AWS_* の環境変数が無いとき(いつ、どう失敗するか) | 黙 | ほかの文書だけ | — | 生成時に例外 | 読んだ | — | — |
| F43 | 自由 | Quick Start 1 | 一時的な認証情報(AWS_SESSION_TOKEN)のとき | 黙 | ほかの文書だけ | — | AWS_SESSION_TOKEN を読む | 読んだ | — | — |
| F44 | 自由 | Quick Start 1 | プロセスの途中で認証情報が更新されたら(IAM ロール) | 黙 | 未決 | 低 | 生成時の値を使い続ける | 動かした | L5 | 文書 |
| F45 | 自由 | Architecture / entry points | リモートを有効にしないとき(/auto)、Core はどこにあり、何で署名するか | 黙 | ほかの文書だけ | — | 「no core attached.」になる | 動かした | — | — |
| F46 | 自由 | Remote | S3_REMOTE_CORE_URL が未設定で接続したら | 黙 | 実装だけ | — | 接続時に error | 読んだ | — | — |
| F47 | 自由 | Configuration lifecycle | 接続後に bootstrapS3 を呼ぶと | 根拠 | 文書どおり | — | — | 読んだ | — | — |
| F48 | 自由 | Configuration lifecycle | deleteObject を同じキーの upload 中に呼ぶと | 根拠 | 文書どおり | — | — | 読んだ | — | — |
| F49 | 自由 | s3-callback | for が何にも当たらないとき | 黙 | 実装だけ | — | 何も起きない | 読んだ | — | — |
| F50 | 自由 | s3-callback | for も祖先も無いとき | 黙 | 実装だけ | — | 何も起きない | 読んだ | — | — |
| F51 | 自由 | s3-callback | for のホストが後から挿入されるとき | 黙 | 実装だけ | — | 付かないまま | 動かした | — | — |
| F52 | 自由 | s3-callback | on が無い / 知らない短縮名のとき | 黙 | 実装だけ | — | 存在しないイベント名を購読する | 読んだ | — | — |
| F53 | 自由 | s3-callback | src の読み込みに失敗したとき | 黙 | 実装だけ | — | s3-callback:error を出す | 読んだ | — | — |
| F54 | 自由 | s3-callback | default export が関数でないとき | 黙 | 実装だけ | — | s3-callback:error を出す | 読んだ | — | — |
| F55 | 自由 | s3-callback | src と inline の両方があるとき | 黙 | 実装だけ | — | src が勝つ | 読んだ | — | — |
| F56 | 自由 | s3-callback | 接続後に on / for / src を変えたら | 黙 | 実装だけ | — | 付け直す | 読んだ | — | — |
| F57 | 自由 | s3-callback | モジュールの読み込みが終わる前に起きたイベントは届くか | 黙 | 実装だけ | — | 届かない。後から補わない | 動かした | — | — |
| F58 | 自由 | Package entry points | Quick Start 2 の remoteEnv.min.js は公開物に在るか | 根拠 | 食い違い | 中 | ファイルは在るが、import map がないと読み込めない | 動かした | M11 | 文書 |
| F59 | 自由 | Quick Start 1 | コメントが指す examples/s3-remote/ は在るか | 根拠 | 食い違い | 低 | ない | 動かした | L6 | 文書 |
| F60 | 自由 | Security | wss.on("upgrade", …) で認証すると本当に呼ばれるか | 根拠 | 食い違い | 中 | 1 度も呼ばれず、接続はそのまま通る | 動かした | M10 | 文書 |
| F61 | 自由 | Security | registerPostProcess の「pre-check」で署名前にキーを拒否できるか | 文書内で食い違う | 文書内の食い違い | 低 | hook は PUT の後に走るので署名前の検査にならない | 読んだ | L7 | 文書 |
| F62 | 自由 | Security | ダウンロードの署名に ResponseContentDisposition を渡せるか | 根拠 | 食い違い | 高 | AwsS3Provider に渡す口がない | 読んだ | H2 | コード、文書 |
| F63 | 自由 | Security | size は provider の wrapper に渡ってくるか | 根拠 | 食い違い | 中 | bucket / prefix / contentType しか渡らない | 動かした | M6 | コード、文書、設定を追加 |
| W01 | 待ち | Architecture | ブラウザの PUT に S3 が何も返さないとき(XHR の期限) | 黙 | 未決 | 中 | 期限がない | 動かした | M9 | コード、設定を追加 |
| W02 | 待ち | Remote / Error types | complete の RPC が返る前に RPC の期限が来たら。サーバは続けているか | 黙 | 実装だけ | — | RPC に期限を付けていない | 読んだ | — | — |
| W03 | 待ち | Post-process | hook が終わらないとき | 黙 | 未決 | 中 | 無期限に待つ | 動かした | M4 | コード |
| W04 | 待ち | Post-process | non-fatal hook が終わらないとき、後続と upload は | 黙 | 未決 | 中 | 無期限に待つ | 読んだ | M4 | コード |
| W05 | 待ち | Error types | サーバが sync に答えないとき | 根拠 | 文書どおり | — | — | 読んだ | — | — |
| W06 | 待ち | JS-only abort | requestUpload の応答待ちの間に abort() したら、promise はすぐ決着するか | 黙 | 未決 | 中 | サーバの応答まで決着しない | 動かした | M4 | コード |
| W07 | 待ち | JS-only abort | abort() の後に promise が決着しないことはあるか(サーバが黙ったとき) | 黙 | 未決 | 中 | ある。次の upload() も無視される | 動かした | M4 | コード |
| W08 | 待ち | Retry | バックオフの待ちの途中で abort() したら | 根拠 | 食い違い | 低 | バックオフの残りを待つ(1.7 秒) | 動かした | L8 | コード |
| W09 | 待ち | Architecture | サーバの Initiate の fetch に S3 が答えないとき | 黙 | 実装だけ | — | 30 秒で打ち切る(controlPlaneTimeoutMs。README にない) | 読んだ | — | — |
| W10 | 待ち | Architecture | サーバの Complete の fetch に S3 が答えないとき(大きいファイルの結合は数分かかりうる) | 黙 | 未決 | 中 | 30 秒で打ち切って失敗と伝え、abortMultipart を呼ぶ | 動かした | M2 | コード |
| W11 | 待ち | state progress | タブが裏に回って rAF が止まったとき、progress と完了は | 黙 | 実装だけ | — | サーバ側の 16 ms タイマーなので影響しない | 読んだ | — | — |
| W12 | 待ち | Multipart URL lifetime | 署名し直しの応答が来ないとき | 黙 | 未決 | 中 | 無期限に待つ | 読んだ | M4 | コード |
| W13 | 待ち | Error types | WebSocket が切れた後、つなぎ直すか。利用者は何をすれば次の upload ができるか | 黙 | 未決 | 中 | つなぎ直さない。要素を DOM から外して付け直すまで「no core attached.」 | 動かした | M5 | コード |
| W14 | 待ち | Architecture | WebSocket が半開き(切断の合図なし)のとき | 黙 | 未決 | 中 | 検知する仕組みがない | 読んだ | M5 | コード |
| W15 | 待ち | s3-callback | callback が async で終わらない / reject するとき | 黙 | 実装だけ | — | reject は s3-callback:error | 読んだ | — | — |
| P01 | 待ち(相手側の状態) | Residual orphan | Initiate を送った後 abort: S3 は uploadId を作り終えていた(応答待ち中の abort)。片付くか | 黙 | 実装だけ | — | 世代を見て abortMultipart を呼ぶ | 動かした | — | — |
| P02 | 待ち(相手側の状態) | Residual orphan | Complete: S3 は結合を終えていたが、応答だけ失われた。失敗と伝わるか、hook は走るか | 黙 | 未決 | 中 | 失敗と伝わり、hook は走らず、object は残る | 動かした | M2 | コード |
| P03 | 待ち(相手側の状態) | Error types | complete RPC: サーバは hook まで終えたが、WebSocket が切れて応答が失われた。利用者には何と見えるか | 黙 | 未決 | 中 | 「connection lost」と見えるが、DB には入っている | 動かした | M3 | コード、文書 |
| P04 | 待ち(相手側の状態) | Quick Start 1 | ws close の core.abort() が、hook の実行中に来たら。hook は最後まで走るか、completed は立つか | 黙 | 未決 | 中 | 残りの hook も全部走る | 動かした | M3 | コード、文書 |
| P05 | 待ち(相手側の状態) | JS-only abort | 利用者の abort() が、complete 送信後(hook の実行中)に来たら | 黙 | 未決 | 中 | hook は全部走り、upload() は空文字で成功する | 動かした | M3 | コード、文書 |
| P06 | 待ち(相手側の状態) | Retry | PUT: S3 は受け終えていたが応答だけ失われた。再試行は安全か | 黙 | 実装だけ | — | 同じキーへの再送 | 読んだ | — | — |
| P07 | 待ち(相手側の状態) | Error types | RPC の期限で失敗と伝えた後、サーバが成功して completed=true が届いたら | 黙 | 実装だけ | — | 期限がないので起きない | 読んだ | — | — |
| P08 | 待ち(相手側の状態) | JS-only abort | abort の RPC がサーバに届かなかった / サーバで失敗したら | 根拠 | 文書どおり | — | — | 読んだ | — | — |
| P09 | 待ち(相手側の状態) | Residual orphan | ブラウザ側の PUT が失敗したことを、サーバの Core はいつ知るか(Core の loading / uploading) | 黙 | 実装だけ | — | abort の RPC で知る。error は残らない | 読んだ | — | — |
| V01 | 値 | prefix × 進行中 | upload の途中で prefix が変わったら、complete / 署名し直し / abort はどのキーに当たるか | 黙 | 実装だけ | — | 開始時の値を使う | 動かした | — | — |
| V02 | 値 | bucket × 進行中 | upload の途中で bucket が変わったら | 黙 | 実装だけ | — | 開始時の値を使う | 動かした | — | — |
| V03 | 値 | content-type × 進行中 | 途中で content-type が変わったら | 黙 | 実装だけ | — | 開始時の値を使う | 読んだ | — | — |
| V04 | 値 | key × 進行中 | 途中で key を書き換えたら | 黙 | 実装だけ | — | 開始時の値を使う | 読んだ | — | — |
| V05 | 値 | 要求 × 要求 | requestUpload が 2 回来たら、先の multipart は片付くか | 黙 | 実装だけ | — | 片付ける | 動かした | — | — |
| V06 | 値 | complete × complete | complete が 2 回来たら hook は 2 回走るか | 黙 | 未決 | 低 | 2 回走る | 動かした | L9 | コード |
| V07 | 値 | complete × PUT | PUT せずに complete(key, etag) を呼ばれたら(etag は実物と照合するか) | 黙 | 未決 | 中 | 照合しない。completed になり hook も走る | 動かした | M6 | コード、文書、設定を追加 |
| V08 | 値 | size × PUT | 申告した size と違う量を PUT されたら | 黙 | 未決 | 中 | 申告値が hook に渡る | 動かした | M6 | コード、文書、設定を追加 |
| V09 | 値 | content-type × PUT | 署名時と違う Content-Type で PUT されたら | 黙 | 未決 | 高 | 通る。S3 には PUT の型が残る | 動かした | H2 | コード、文書 |
| V10 | 値 | presigned PUT URL × 完了後 | 完了(スキャン合格)後、期限内に同じ URL へもう一度 PUT されたら | 黙 | 未決 | 中 | 差し替えられる | 動かした | M7 | 文書、設定を追加 |
| V11 | 値 | presigned PUT URL × abort 後 | abort の後も URL は期限まで使えるか | 黙 | 未決 | 中 | 使える | 読んだ | M7 | 文書、設定を追加 |
| V12 | 値 | 属性 × サーバの値 | 要素の prefix 属性を消したら、サーバの値に戻るか | 黙 | 未決 | 高 | 空文字を送る。prefix なしでバケットの直下に書く | 動かした | H1 | コード、文書 |
| V13 | 値 | error × completed | error が出た後に次の upload を始めたら error は null になるか | 根拠 | 食い違い | 低 | ブラウザ側で起きた失敗は、次の upload が成功するまで error に残る | 動かした | L17 | コード |
| V14 | 値 | Core の command × 他人の key | requestDownload / deleteObject をブラウザから呼べるか。prefix の外の key を渡したら | 黙 | 未決 | 高 | 呼べる。他人のファイルの読み取りと削除ができた | 動かした | H1 | コード、文書 |
| V15 | 値 | signMultipartPart × 別の key/uploadId | 進行中でない key / uploadId を渡されたら | 黙 | 実装だけ | — | 拒否する | 読んだ | — | — |
| V16 | 値 | 同じキー × 2 接続 | 別の接続が同じキーを同時に送ったら | 黙 | 未決 | 高 | 後の書き込みが残る | 読んだ | H5 | 文書、設定を追加 |
| S01 | 構造・数値 | multipart-concurrency | 0 のとき | 黙 | 実装だけ | — | 既定の 4 | 動かした | — | — |
| S02 | 構造・数値 | multipart-concurrency | 負・小数・"abc" のとき | 黙 | 実装だけ | — | 既定の 4 | 動かした | — | — |
| S03 | 構造・数値 | multipart-threshold | 0 のとき(0 バイトのファイルも) | 黙 | 実装だけ | — | 0 は既定の 8 MiB | 動かした | — | — |
| S04 | 構造・数値 | multipart-threshold | 負 / "abc" のとき | 黙 | 実装だけ | — | 既定の 8 MiB | 動かした | — | — |
| S05 | 構造・書式 | multipart-threshold | "8MB" のような単位つき | 黙 | 実装だけ | — | "8MB" は既定の 8 MiB | 動かした | — | — |
| S06 | 構造・数値 | multipart-threshold | 5 GiB を超える値(単発 PUT の上限は 5 GB) | 黙 | 実装だけ | — | そのまま単発で送り、S3 に任せる | 読んだ | — | — |
| S07 | 構造・数値 | put-retries | 0 のとき | 根拠 | 文書どおり | — | — | 動かした | — | — |
| S08 | 構造・数値 | put-retries | 負 / "abc" / 小数 / Infinity | 黙 | 実装だけ | — | 既定の 3 | 動かした | — | — |
| S09 | 構造・数値 | file | 0 バイトのファイル | 黙 | 実装だけ | — | 通る(progress は 0/0) | 動かした | — | — |
| S10 | 構造・個数 | Multipart sizing | パートが多いとき(1 回の応答に全 URL が載るなら、リモートのフレーム上限に当たるか) | 黙 | 未決 | 中 | 約 14 GiB(一時認証なら約 4〜5 GiB)から、始まらずに止まる | 動かした | M1 | コード |
| S11 | 構造・数値 | Multipart sizing | S3 の object 上限・パート上限(5 GB)を超える size | 黙 | 実装だけ | — | S3 に任せる | 読んだ | — | — |
| S12 | 構造・数値 | TTL | defaultExpiresInSeconds が 7 日を超えるとき | 根拠 | 文書どおり | — | 署名のときに例外 | 動かした | — | — |
| S13 | 構造・数値 | TTL | defaultExpiresInSeconds が 0 / 負 / NaN / 小数 / "3600" | 黙 | 実装だけ | — | 署名のときに例外 | 動かした | — | — |
| S14 | 構造・数値 | TTL × eager refresh | TTL が 60 秒未満のとき(毎回署名し直しか) | 黙 | 実装だけ | — | 毎回署名し直す | 動かした | — | — |
| S15 | 構造・書式 | key | 空白・+・?・#・%・日本語・絵文字を含むキー | 黙 | 実装だけ | — | 通る | 動かした | — | — |
| S16 | 構造・書式 | key | .. を含むキーは本当に S3 へ届くか(URL の正規化) | 根拠 | 食い違い | 低 | URL が正規化されて 403。S3 に届かない | 動かした | L10 | コード |
| S17 | 構造・書式 | key | 1,024 バイトを超えるキー | 黙 | 文書どおり | — | — | 動かした | — | — |
| S18 | 構造・書式 | key | 先頭が / のキー | 根拠 | 文書どおり | — | — | 動かした | — | — |
| S19 | 構造・書式 | bucket | / や ? を含む bucket | 黙 | 未決 | 高 | サーバが別のホストへ fetch し、応答の本文がブラウザに返る | 動かした | H1 | コード、文書 |
| S20 | 構造・書式 | endpoint | 末尾に / がある endpoint | 黙 | 実装だけ | — | 正しくつなぐ | 動かした | — | — |
| S21 | 構造・書式 | content-type | 空文字の属性 | 黙 | 実装だけ | — | file.type を使う | 読んだ | — | — |
| S22 | 構造・数値 | requestMultipartUpload | size が 0 / 負 / NaN / 文字列でサーバに届いたら | 黙 | 実装だけ | — | size は拒否。partSize=NaN はパート 0 個 | 動かした | — | — |
| N01 | 言い切り | Security | 「so user A cannot upload into user B's namespace」× prefix はブラウザからも設定できる | 根拠 | 食い違い | 高 | prefix 属性だけで他人の名前空間に書けた | 動かした | H1 | コード、文書 |
| N02 | 言い切り | Wrapper recipe | 「no presigned URL is minted, and S3 sees nothing」× Content-Type を偽って申告し、別の型で PUT | 根拠 | 食い違い | 高 | 申告と違う text/html が通った | 動かした | H2 | コード、文書 |
| N03 | 言い切り | Wrapper recipe | 「pass-through for the rest … cannot leak unauthorized bytes」× presignDownload / deleteObject に他人の key | 根拠 | 食い違い | 高 | presignDownload / deleteObject は他人の key でも通る | 動かした | H1 | コード、文書 |
| N04 | 言い切り | CORS | 「the registerPostProcess hook never see an empty etag — silent data corruption is no longer possible」× complete を直接呼ぶ | 根拠 | 食い違い | 中 | etag なしで complete を呼ぶと hook に undefined が渡る | 動かした | M6 | コード、文書、設定を追加 |
| N05 | 言い切り | Error types | 「Every failure produces exactly one s3-uploader:error」× multipart で複数パートが同時に失敗 | 根拠 | 文書どおり | — | — | 読んだ | — | — |
| N06 | 言い切り | Error types | 「exactly one」× abort() | 根拠 | 文書どおり | — | — | 動かした | — | — |
| N07 | 言い切り | Error types | 「exactly one」× file 未指定・設定不足の失敗 | 根拠 | 文書どおり | — | — | 動かした | — | — |
| N08 | 言い切り | Error types | 「once, however much was in flight」× WebSocket 切断が multipart の途中 | 根拠 | 文書どおり | — | — | 動かした | — | — |
| N09 | 言い切り | Quick Start | 「Cheap no-op when no upload is in flight」× 完了直後の close(completed や url を壊さないか) | 根拠 | 食い違い | 低 | 完了後の url と completed を消す | 動かした | L11 | 文書 |
| N10 | 言い切り | Quick Start | 「the only path that actually cancels」× requestMultipartUpload の途中で切断 | 根拠 | 文書どおり | — | — | 読んだ | — | — |
| N11 | 言い切り | Extension points | 「leaves no S3 state behind」× initiateMultipart の wrapper が inner の後に投げる | 根拠 | 文書どおり | — | — | 読んだ | — | — |
| N12 | 言い切り | Multipart URL lifetime | 「You do not need to configure anything」× ブラウザの時計が進んでいる / 遅れている | 根拠 | 文書どおり | — | — | 読んだ | — | — |
| N13 | 言い切り | Scaling | 「A 100 GB upload and a 1 KB upload cost the server roughly the same」× パート数分の署名 | 根拠 | 食い違い | 中 | 100 GiB は始まらない。署名 9,999 回、応答 4.8 MB | 動かした | M1 | コード |
| N14 | 言い切り | Post-process | 「url not published」× 前回の url が残っている | 根拠 | 文書どおり | — | 新しい url は出ない(前回の値は残る。F11) | 動かした | — | — |
| N15 | 言い切り | Multipart sizing | 「Auto-scaled upward to fit」× 式どおりのパート数が 10,000 以内か | 根拠 | 文書どおり | — | — | 動かした | — | — |
| N16 | 言い切り | originalError | 「null whenever error is」× abort 後・次の upload の開始時 | 根拠 | 文書どおり | — | — | 読んだ | — | — |
| N17 | 言い切り | Retry | 「user abort(): loop bails immediately」× 署名し直し中の abort | 根拠 | 食い違い | 低 | 中止の後に 3 パートの PUT が出た | 動かした | L8 | コード |
| N18 | 言い切り | Remote wire | 「Core drops undefined members」× headers が無い provider | 根拠 | 文書どおり | — | — | 読んだ | — | — |
| C01 | 再入・破棄 | s3-callback | callback が例外を投げたら、ほかの callback と upload は続くか | 黙 | 未決 | 低 | ほかは続くが、コンソールに何も出ない | 動かした | L12 | コード |
| C02 | 再入・破棄 | s3-callback | completed の callback の中で次の upload() を呼んだら(連続アップロード) | 黙 | 未決 | 高 | 黙って捨てる。upload() は前のファイルの URL を返す | 動かした | H3 | コード、文書 |
| C03 | 再入・破棄 | s3-callback | error の callback の中で upload() をやり直したら | 黙 | 未決 | 高 | 黙って捨てる | 動かした | H3 | コード、文書 |
| C04 | 再入・破棄 | Post-process | hook の中で core.abort() を呼んだら | 黙 | 実装だけ | — | upload() は空文字で成功する | 動かした | — | — |
| C05 | 再入・破棄 | Post-process | hook の中で core.deleteObject(key) を呼んだら(推奨されたロールバック) | 根拠 | 文書どおり | — | — | 動かした | — | — |
| C06 | 再入・破棄 | 要素 | upload 中に要素が DOM から外されたら | 黙 | 実装だけ | — | 中止する | 読んだ | — | — |
| C07 | 再入・破棄 | 要素 | upload 中に要素が別の親へ移されたら(外れてすぐ付く) | 黙 | 未決 | 高 | 古い実行が再開して PUT し、新しい版を上書きする | 動かした | H4 | コード |
| C08 | 再入・破棄 | 要素 | 要素を外した後に upload() を呼んだら | 黙 | 実装だけ | — | 「no core attached.」 | 動かした | — | — |
| C09 | 再入・破棄 | s3-callback | s3-callback 要素が外れたら購読は止まるか。読み込み中に外れたら | 黙 | 実装だけ | — | 止まる | 読んだ | — | — |
| C10 | 再入・破棄 | Post-process | postprocess-warning の listener が投げたら | 黙 | 見ていない | — | — | — | — | — |
| C11 | 再入・破棄 | JS-only abort | abort() を 2 回続けて呼んだら | 黙 | 実装だけ | — | 無害 | 読んだ | — | — |

## 実装を読んで足した行

| ID | 出どころ | README の節 | 条件が成り立たない側 | 固定時 | 判定 | 重さ | v0.3.0 で分かったこと | 確かめ方 | 項目 | 対応 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| X01 | 実装を読んで足した | — | S3 が結合している途中で abort() したら | — | 実装だけ | — | 結合中に abort() すると abortMultipart も送る(結果は S3 次第) | 動かした | — | — |
| X02 | 実装を読んで足した | — | completeMultipart が追い越された後に S3 の応答が届いたら | — | 未決 | 低 | 追い越された completeMultipart が、新しい upload の etag を上書きする | 動かした | L13 | コード |
| X05 | 実装を読んで足した | — | 追い越された requestUpload は、README の表どおり拒否されるか | — | 食い違い | 低 | 追い越された requestUpload は、拒否されず、署名済み URL を返す | 動かした | L14 | コード |
| X06 | 実装を読んで足した | — | S3 のエラーの本文は、ブラウザまで届くか | — | 未決 | 低 | S3 の応答の本文(XML)が error.message に入ってブラウザに届く | 動かした | L15 | コード |
| X09 | 実装を読んで足した | — | hook が一時的に失敗した後、complete() をやり直せるか | — | 未決 | 低 | hook が一時的に失敗したとき、complete() をやり直せない | 動かした | L16 | 文書 |
