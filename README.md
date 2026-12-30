# MouseKernel 7.4 enterprise

企業・会社向けの単一JSファイルランタイム。CSP環境で動作し、ログイン時に
復号される暗号化VFS、Bash/sh互換シェル、内蔵TTY（ログイン画面付き）、
nano等の実務コマンドを搭載する。UnionX POSIX+（4.19MB）から必要な機能だけを
取り、軽量さを維持した。

- ファイル: `mousekernel-enterprise.js`（695,958 バイト、POSIX+比 16.6%）
- `Unionx.version === '7.4.0'`、`Unionx.kernelRelease === '7.4.0-mouse-enterprise'`
- `Unionx.edition === 'enterprise'`
- API名は互換のため `window.Unionx` のまま
- ネズミロゴimageなし、ゲーム/おもちゃコマンドなし

## 導入（企業配備）

JSは自社オリジンでセルフホストすること。CDNの未固定URLを読み込まない。

```html
<script src="/js/mousekernel-enterprise.js" data-mode="tty"
        integrity="sha384-2wzlihIebRT9w4rAQ3e2k0K132RI+q8bwSruqCHaWWP9qEHcjzFI/JsSAFiIGZpY" crossorigin="anonymous"></script>
```

推奨CSPヘッダー（コアはこの下で動作する。`unsafe-eval` 不要、インライン
スクリプト不要、外部リソースなし）:

```text
Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'
```

注意:

- TTYのスタイルはCSSOM（`element.style`）のみで適用するため
  `style-src 'self'` で問題ない。`<style>`要素は注入しない。
- `download` コマンドはBlob URL経由の保存を使う。厳格CSPでブロックされる
  環境では `Unionx.fs.read()` 等でページ側から取得すること。
- WebCrypto（`crypto.subtle`）が必要なため、HTTPS等のセキュアコンテキスト
  が必須。
- `#!/bin/js` カスタムコマンドは動的コード評価が本質的に必要なため、
  enterprise/CSPモードでは無効（終了コード126で明示エラー）。
  `#!/bin/bash` / `#!/bin/sh` スクリプトは動作する。これはCSP対応との
  トレードオフであり、意図的な仕様。

## 初回セットアップとログイン

TTYモードでは初回起動時に管理者ユーザー名とパスワード（12文字以上）を
設定し、リカバリキーが一度だけ表示される。2回目以降はログイン画面から
復号される。

ヘッドレス/API:

```js
window.UnionxConfig = {
  mode: 'headless',            // 'tty' | 'headless' | 'manual'
  root: 'persistent',          // 'persistent' | 'volatile'
  enterprise: {
    requireEncryption: true,   // 既定true。falseは開発用（平文保存）
    sessionTimeoutSec: 900,    // 無操作で自動ロック（0で無効）
    passwordMinLength: 12,
    pbkdf2Iterations: 600000,
    quotaBytes: 0,             // 0 = VFSパーティション容量
    hostname: 'mousekernel'
  }
};
await Unionx.ready;
await Unionx.setup({ username: 'admin', password: '...' }); // 初回のみ、リカバリキーを返す
await Unionx.unlock(password);        // または Unionx.unlock(recoveryKey)
const r = await Unionx.exec('ls -la ~');
await Unionx.lock();                  // 鍵素材をメモリから消去
Unionx.enterprise.status();           // 状態（locked/user/暗号方式など）
```

ロック中は `exec` / `fs` / シリアル実行が拒否される。セッションタイム
アウト（既定15分）で自動ロック。誤パスワードは指数バックオフ＋5回失敗で
30秒ロックアウト。

## 暗号化設計（LUKS風 + fscrypt風）

**正直な命名**: 実LUKS / 実fscryptとバイト互換ではない。設計思想を
WebCryptoで実装した「LUKS風ボリューム暗号化」と「fscrypt風ディレクトリ
暗号化」である。

- データ暗号: AES-GCM-256（認証付き暗号。改ざんは復号時に検出）
- パスワードKDF: PBKDF2-HMAC-SHA256、既定600,000回（OWASP推奨水準）。
  端末性能に応じて `pbkdf2Iterations` で調整可能（下げる場合はリスク評価を）
- マスター鍵: 32バイト乱数（`crypto.getRandomValues`）。平文では保存しない
- 鍵スロット: ユーザーパスワード用、リカバリキー用、`useradd`+`passwd`で
  追加ユーザー用、`cryptsetup luksAddKey`で追加リカバリ用。各スロットが
  マスター鍵をラップ（AES-GCM、AAD付き）
- VFS全体のスナップショットを暗号化してIndexedDBに保存。書き込みは
  二重スロット（stateA/stateB）＋ポインタの原子スワップで、書き込み途中
  のクラッシュでも前世代が残る
- fscrypt風: ディレクトリ毎の鍵（マスター鍵でラップ）。ファイル内容も
  ファイル名も暗号文ブロブ内にあり、IndexedDB生データには現れない。
  `fscrypt lock <dir>` で平文をメモリVFSからも除去
- `lock` / `logout` / `cryptsetup luksClose`: マスター鍵・ディレクトリ鍵を
  ゼロ消去し、VFSを骨格に戻してログイン画面へ

脅威モデル:

- 守るもの: IndexedDBに保存されたデータの静止時（at rest）機密性・完全性。
  端末紛失、ブラウザプロファイルのコピー、他オリジンからの読み取り等
- 守らないもの: 侵害されたページ自体（XSS等）からの読み取り。復号後の
  平文はページのメモリ内にある。だからこそ上記CSPとセルフホストが前提
- パスワードを忘れ、リカバリキーも失うと復旧不能（設計通り）

コマンド:

```text
cryptsetup status | luksOpen | luksClose | luksAddKey | isLuks
fscrypt setup | encrypt <dir> | status | lock <dir> | unlock <dir>
backup [file] / restore <file>   # 暗号化アーカイブの書き出し/取り込み
```

## VFS・ユーザー・権限

- ルートは既定で永続（暗号化スナップショット）。読み込み時引数
  `root: 'volatile'` / `data-root="volatile"` で揮発
- ユーザー/グループ/権限（owner/group/other、rootバイパス、`/tmp` sticky
  bit）を実際に強制。`useradd` / `passwd` / `sudo` / `su` / `groups`
- `sudo` はsudoグループ所属＋パスワード認証、監査ログ記録
- 監査ログ: ログイン成功/失敗、sudo、su、暗号化操作、ロック等を
  `/var/log/audit.log` と `auditctl` / `lastlog` で参照
- `fsck --vfs [-y]`: VFSメタデータ検査・修復（孤児ノード、異常モード、
  切れたリンク等）。パーティション向け `fsck` も従来通り
- `vfs` / `fdisk` / `parted` / `mkfs*` / `lsblk` / `blkid` / `mount` /
  `umount` / `df` / `du` / `quota`（mousekernelから継続）
- `/proc`・`/dev` は毎回再生成。システムファイルはアップグレード時に
  更新され、ユーザーデータは上書きされない

## Bash/sh互換

`bash` と `sh` は同一シェルエンジン（bashモードフラグ付き）。対応範囲は
実bashとの比較コーパスで検証済み（実bash 5.2との比較コーパス347/347合格（stdout+終了コード））:

パイプ、リダイレクト（`> >> < 2> 2>&1 &>` heredoc/herestring、fd複製）、
`&& || ; &`、if/elif/else、for/while/until/case、関数+local、配列と
`${arr[@]}`、`[[ ]]`（パターン/正規表現）、`$(( ))` 算術、
パラメータ展開（`:- := :? :+ # :off:len #pat %pat /pat/rep ^^ ,,`）、
コマンド置換 `$()` とバッククォート、プロセス置換、グロブ、ブレース展開、
チルダ、クォーティング、alias、履歴展開 `!!`/`!n`、`set -e/-u/-x/-o pipefail`、
trap、getopts、shift、source/.、test/[、終了コード、`$? $$ $! $@ $* $#`。

既知の非互換: パイプラインは逐次・キャプチャ実行（無限生産者の並行実行なし）、プロセス置換は/tmp一時ファイル経由（`>(cmd)`は本体終了後に実行）、alias展開は実行時（同一行で定義+使用がbashと異なる）、extglob常時有効、`[[ =~ ]]`の括弧付き正規表現は変数経由で渡すこと、coprocなし、compgen/complete/bind/fc/enable/ulimit/caller/timesなし、シグナルはジョブ管理上の記録のみ（実行中JSは中断不可）、算術はJS数値（64bitラップなし）、LINENO近似、namerefは基本形のみ

## コマンド一覧（136個）

/bin: bash sh ls cat cp mv rm mkdir rmdir touch ln chmod chown stat file du df head tail wc sort uniq cut tr tee grep sed awk find xargs diff cmp tar gzip gunzip zip unzip sha256sum md5sum base64 hexdump od strings ps top kill date env printenv which type id whoami groups hostname uname free uptime dmesg mount umount lsblk blkid vfs nano less edit useradd passwd sudo su auditctl lastlog lock logout upload download get seq yes tac rev nl fold expand unexpand paste comm tree realpath readlink mktemp dd shred timeout clear tty logname basename dirname sleep printf echo test [ true false fscrypt backup restore quota arch base32 cal egrep fgrep install join more nproc pwd sha1sum sha512sum split users who zcat zipinfo（128個）

/sbin: fdisk parted mkfs mkfs.ext4 mkfs.vfat mkfs.idbfs fsck cryptsetup（8個）

各コマンドに `--help` あり。manページの嵩は持たない（軽量優先）。

- nano: TTYフルスクリーン。Ctrl+O保存、Ctrl+X終了（保存確認）、
  Ctrl+W検索、Ctrl+K/U行カット/ペースト、カーソルキー、ステータスバー
- less: ページング、`/検索`、n/N、q
- awk: BEGIN/END、パターン/アクション、フィールド、print/printf、制御構文、
  文字列関数の実サブセット（動的評価なしのインタプリタ）
- tar（ustar、gzip対応）、zip/unzip（store+deflate、CRC32）、
  gzip/gunzip（CompressionStream）、sha256sum（WebCrypto）、md5sum
- upload / download / get、シリアル実行 `Unionx.serial`
  （Mouse Bootloader互換）

## TTY

`data-mode="tty"` で内蔵TTY。テキストのみ、ロゴimageなし。ログイン画面→
シェル。スクロールバック、履歴、複数行PS2、Ctrl+C/L/A/E/U/K/W、
タブ補完。スタイルはCSSOMのみ。

## 検証状況

- Bashコーパス（実bash 5.2比較）: 347/347、enterprise固有チェック20/20
- コマンド群（tar/zip/gzip往復、awk/sed/grep/find/xargs/diff、nanoキー操作、lessページング、権限拒否）: 351アサーション合格
- 暗号化/ログイン/ロック（平文マーカーがIndexedDB生データに無いこと、fscryptファイル名秘匿、誤パスワード拒否、改ざん検出、リカバリキー、ロック中exec/fs拒否、再起動跨ぎ永続、揮発モード、セッションタイムアウト、CSP静的スキャン）: 10/10
- TTYログイン（getter-only datasetシム、初回セットアップ、パスワード非表示、誤パスワード拒否）: 2/2
- 統合スモーク（実ビルド経由のbash機能・コマンド群・シリアル・TTY経由nano）: 4/4

未検証（正直に）: 実ブラウザでのWebCrypto/IndexedDB/CSPヘッダー強制、
ファイルピッカー（upload）、Blobダウンロード。Node + DOM/IndexedDB/
WebCryptoシムで検証している。

## 制限

- 実Linuxではない。ARM64バイナリは実行できない。カーネル名は製品名
- ネットワークなし（`connect-src 'none'` 前提の設計）
- `#!/bin/js` はCSPのため無効（上記）
- マルチタブ同時書き込みは最終書き込み優先（世代番号で検出可能）

https://polandballhub-operator.github.io/mousekernel-os/unionx-upp-onionx-switch.html
