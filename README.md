# アレクサでチャッピーと話す 手順書

「アレクサ、チャッピーを開いて」で会話できるようにします。作業はパソコンがおすすめです。

## 中身

- `alexa/interaction_model_chappy.json` … Alexaの画面に貼り付ける設定
- `vercel/` … Vercelに置くコード（GitHubに入れるのはこのフォルダの中身）

## 1. OpenAIのAPIキーを作る

1. https://platform.openai.com に登録し、少額をチャージする（ChatGPTの有料プランとは別料金）
2. APIキーを作り、控えておく（一度しか表示されません。人に見せないこと）

## 2. Alexaのスキルを作る

1. https://developer.amazon.com/alexa/console/ask を開き、Echoと同じAmazonアカウントでログインする
2. 「スキルの作成」を押し、次のように選ぶ
   - 名前：チャッピー
   - 言語：日本語（日本）
   - 種類：その他
   - モデル：カスタム
   - ホスティング：独自のプロビジョニング
   - テンプレート：スクラッチで作成
3. 左メニューの「JSONエディター」の中身を全部消し、`interaction_model_chappy.json` の中身を貼る
4. 「モデルを保存」→「モデルをビルド」を押す
5. スキル一覧に戻り、スキルIDをコピーする（`amzn1.ask.skill.` で始まる文字）

## 3. Vercelに置く

1. GitHubで新しいリポジトリ（非公開でよい）を作り、`vercel` フォルダの中身を入れる
   - `api` フォルダ、`package.json`、`vercel.json` が一番上の階層に並ぶようにする
2. https://vercel.com にGitHubでログインし、そのリポジトリをImportする
3. Deployを押す前に、環境変数を2つ入れる
   - `OPENAI_API_KEY`：1で作ったキー
   - `ALEXA_SKILL_ID`：2でコピーしたスキルID
4. Deployを押す
5. `https://（プロジェクト名）.vercel.app/api/alexa` をブラウザで開き、「設定済み」が2つ出るか確認する

環境変数をあとから変えたときは、再デプロイするまで反映されません。

## 4. AlexaとVercelをつなぐ

1. Alexaの左メニュー「エンドポイント」で「HTTPS」を選ぶ
2. 「デフォルトの地域」に、3で確認したURLを貼る
3. 証明書は「証明機関からのワイルドカード証明書を持つドメインのサブドメイン」を選び、保存する
4. 上の「テスト」タブで「非公開」を「開発中」に変える
5. Echoに「アレクサ、チャッピーを開いて」と話しかける

公開の申請は不要です。「公開」「認定」のタブは触らなくて大丈夫です。

## 困ったとき

| 症状 | 確認すること |
|---|---|
| スキルが開かない | EchoとAlexa開発者コンソールが同じAmazonアカウントか。「テスト」が「開発中」か |
| 「スキルの応答に問題があります」と言う | エンドポイントのURLが `/api/alexa` で終わっているか。`ALEXA_SKILL_ID` が合っているか |
| 「APIキーが正しくない」と言う | `OPENAI_API_KEY` を貼り直して再デプロイ |
| 「残高が足りない」と言う | OpenAIのAPIにチャージする |
| URLを開くとログイン画面になる | 長いURLではなく、Vercelの「Domains」にある本番用のURLを使う |

## 個人情報について

- Alexaアプリの「Alexaプライバシー」で、録音を「保存しない」に変える
- OpenAIのAPIは、初期設定では会話を学習に使わない。不正利用の監視用の記録は原則最長30日残る
- パスワード、カード番号、マイナンバーは話さない

## 変えたいとき

- 話し方や性格：`api/alexa.js` の `PERSONALITY` を書き換える
- AI：環境変数 `AI_PROVIDER` を `claude` か `gemini` にし、`ANTHROPIC_API_KEY` か `GEMINI_API_KEY` を入れて再デプロイする（Geminiの無料枠では個人情報を話さない）
