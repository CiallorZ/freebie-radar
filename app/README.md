# app/ — 资源雷达 Android 客户端（Flutter）

原生 Flutter，只做 Android。当前是 **P1**：列表 / 频道 tab / 搜索 / 筛选 / 详情 / 登录 / 收藏与已读。

P0 骨架只拉一次 `GET /api/items?limit=20`；P1 换成真实口径：

- **列表**：`GET /api/items`（`preset` / `q` / 时间窗 / `category` / `kind` / `obtain` / `minScore` / `source` / `onlyFree` 等），下拉刷新、触底分页（`offset` 递增）、下拉到底显示「已经到底了 · 共 N 条」
- **频道 tab**：运行时来自 `GET /api/taxonomy` 的 `channels`（可配置），外加「我的收藏 / 已关闭」两个登录后才出现的固定视图；未登录点固定视图会引导登录，不做假数据
- **详情**：`GET /api/items/:id`，正文用自己写的白名单 HTML→富文本解析器渲染（`lib/content_html.dart`），保留 `<p>/<h*>/<ul>/<li>/<strong>/<code>/<a>` 的层级与样式，丢弃脚本、`on*` 事件属性、`javascript:` 链接，不嵌 WebView
- **登录**：`POST /api/auth/password/login`，会话 cookie 放 `flutter_secure_storage`（不存明文密码）；登录后收藏 / 已读 / 关闭走 `PATCH /api/me/items/:id`，列表与详情共享同一份状态
- **未登录**：已读状态只落本地（`shared_preferences`），收藏与关闭弹登录引导，不静默失败

## 接口地址

默认 `http://10.0.2.2:8788`（`10.0.2.2` 是 Android 模拟器访问宿主机 `127.0.0.1` 的固定别名）。

两种改法：

```sh
# 1. 编译期指定，真机调试用内网 IP
flutter run --dart-define=RADAR_BASE_URL=http://192.168.1.10:8788

# 2. 跑起来以后点右上角头像 →「修改接口地址」（持久化，换地址会退出当前登录）
```

明文 HTTP 是有意开的：`android/app/src/main/AndroidManifest.xml` 里 `usesCleartextTraffic="true"`，上 HTTPS 之前别关。

## 常用命令

```sh
flutter pub get
flutter analyze
dart format lib test
flutter test
flutter build apk --debug
flutter run            # 需要先起模拟器
```

宿主机那侧先跑 `pnpm start`（默认监听 `127.0.0.1:8788`），`data/radar.db` 里已有的条目就会出现在列表里。

## 目录

- `lib/main.dart` — 入口，`MaterialApp` + `ThemeMode.system`，固定 `zh_CN`
- `lib/app_config.dart` — baseUrl 默认值与归一化（去尾斜杠）
- `lib/api.dart` — 接口调用；所有失败抛 `ApiFailure`，错误文案就是接口原文
- `lib/models.dart` — `RadarItem` / `Taxonomy` / `ChannelConfig` 等解析（字段容错）
- `lib/feed_query.dart` — 查询条件与 `preset` 口径，纯函数拼查询参数，便于单测
- `lib/feed_controller.dart` — 列表状态机：首屏 / 分页 / 刷新 / 错误 / 到底
- `lib/app_state.dart` — 会话、baseUrl、收藏/已读/关闭的个人状态（`ChangeNotifier`）
- `lib/storage.dart` — `shared_preferences`（已读、上次频道）与 `flutter_secure_storage`（会话 cookie）
- `lib/content_html.dart` — 白名单 HTML→富文本解析器
- `lib/pages/feed_page.dart` — 列表页（频道 tab + 搜索 + 筛选入口）
- `lib/pages/item_detail_page.dart` — 详情页（正文、标签、原文、收藏/已读/关闭）
- `lib/pages/login_page.dart` — 账号密码登录
- `lib/pages/filter_sheet.dart` — 筛选面板（时间窗 / 分类 / 类型 / 获取方式 / 只看免费 / 最低分）
- `lib/theme.dart` — 深浅两套主题，同一 seed 色
- `docs/screenshots/` — 真机/模拟器截图（P1 走查留档，见该目录 README）

## 发版与签名

发版（推 `v*` tag）时，`.github/workflows/release.yml` 建好 Release 并写正文，接着 `.github/workflows/app-release.yml`
（`workflow_run` 等 Release 成功）构建 **release 签名** 的 APK 挂到同一个 Release 上：通用包 `radar-<版本>-universal.apk`
和按 ABI 拆的 `radar-<版本>-arm64-v8a.apk`（体积约 1/3，方便直装）。`workflow_dispatch` 只构建、只传 artifact，不碰 Release。

### 签名机制

`android/app/build.gradle.kts` 按这个顺序找 release 签名材料：

1. `android/key.properties`（本机或 CI 现场生成，已在 `.gitignore` 里）：
   ```
   storeFile=H:/WorkSpace/freebie-radar/.app-keys/radar-release.jks
   storePassword=<口令>
   keyAlias=radar-release
   keyPassword=<口令>
   ```
   注意 `storeFile` 用正斜杠 —— `key.properties` 是 Java Properties 格式，反斜杠是转义符。
2. 环境变量 `ANDROID_KEYSTORE_PATH` / `ANDROID_KEYSTORE_PASSWORD` / `ANDROID_KEY_ALIAS` / `ANDROID_KEY_PASSWORD`。
3. 两处都没有 → release 构建回退 debug 签名，**不会红**。所以没配 key 的机器上 `flutter build apk --debug`（以及
   `--release` 看一眼效果）都照常能跑；要确认产物到底是谁签的，用
   `apksigner verify --print-certs build/app/outputs/flutter-apk/app-release.apk` 看 DN。

不开 R8/minify，这一层只负责签名。

### keystore 与备份

- 位置：`H:\WorkSpace\freebie-radar\.app-keys\`
  - `radar-release.jks` — PKCS12，RSA 4096，validity 10000 天，alias `radar-release`，
    dname `CN=ZiChuanLan, OU=freebie-radar, O=ZiChuanLan, L=Shanghai, ST=Shanghai, C=CN`
  - `credentials.txt` — alias / 口令 / dname 记录
- 仓库根 `.gitignore` 里有 `/.app-keys/`，`app/android/.gitignore` 里有 `key.properties`、`**/*.jks`、`**/*.keystore`，
  双保险挡住误提交；路径本身在 git 仓库外不等于安全，别只靠路径。
- CI 用的口令存在仓库 secrets：`ANDROID_KEYSTORE_BASE64`（jks 的 base64 单行）、`ANDROID_KEYSTORE_PASSWORD`、
  `ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD`。要改这四个值用 `gh secret set <名字> -R ZiChuanLan/freebie-radar`
  （值走 stdin，别在命令行回显）。

### 这个 key 丢了会怎样

**丢了这个 keystore，已经装过 app 的手机就再也无法覆盖升级，只能卸载重装**（Android 只允许同一签名且同包名的
APK 覆盖安装）。实测过一次换签名的后果：

```
adb install -r app-release.apk
Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: Existing package top.zichuanlan.radar signatures do not match newer version; ignoring!]
```

所以 `radar-release.jks` 和 `credentials.txt` 至少两处离线备份（密码管理器 + 移动硬盘/私有云），别只有本机这一份。
`credentials.txt` 里是明文口令，别丢也别传上去。

### 轮换 key

只有在 key 泄露或确实丢失时才轮换，轮换后的第一个版本必须提醒用户**卸载旧版再装**：

1. 按上面的参数生成新的 `radar-release.jks`，写进 `H:\WorkSpace\freebie-radar\.app-keys\`（旧的先留着，别急着删）。
2. 更新四个 secrets（`ANDROID_KEYSTORE_BASE64` 要重新 base64 单行）。
3. 打 tag 发版，`apksigner verify --print-certs` 确认 DN 与 SHA-256 是新证书。
4. 发版说明里写明「本版签名更换，需卸载重装」。

本地要跑真正的 release 签名构建，就在 `app/android/key.properties` 里写上面那四行（CI 里由 workflow 现场生成）。

## 构建环境注意

这台开发机（Windows + Flutter 3.50.2 + AGP 8.x）上有三处踩过坑、已经固化的设置，改之前先看这里：

1. `flutter_secure_storage` 固定在 `^9.2.4`。11.x 要求更高的 AGP/compileSdk，在本机工具链上 `processDebugNavigationResources` 阶段直接 NPE；`shared_preferences_android` 固定在 `2.4.28`、`path_provider_android` 固定在 `2.2.23`，因为更新的版本改成依赖 `jni` 原生构建，会拉 CMake 3.22.1（本机下载不动）并需要 `enable-native-assets`。
2. `android/gradle.properties` 里 `kotlin.incremental=false`：Windows 上 Kotlin 增量编译缓存经常关不掉（文件被占用），整个 `assembleDebug` 直接失败。
3. 本机 Gradle 走 `~/.gradle/init.d/cn-mirrors.gradle` 里的阿里云镜像，且镜像必须排在 `storage.googleapis.com`（DNS 不解析）之前——Gradle 一旦在某个仓库上碰到 UnknownHost 就整次解析失败，不会再往后试镜像。
