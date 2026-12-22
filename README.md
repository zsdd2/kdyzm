# 取件助手后台

<!-- release-versions:start -->
| 后台 | Android App | 浏览器插件 |
| --- | --- | --- |
| 3.2.20 | 3.2.16 | 1.2.1 |
<!-- release-versions:end -->

[版本记录](CHANGELOG.md) · [发行与下载](https://github.com/zsdd2/kdyzm/releases)

## 直接拉取部署

需要 Docker Engine + Compose v2。**新部署不需要提前配置 PUBLIC_BASE_URL、ADMIN_TOKEN、COOKIE_ENCRYPTION_KEY，也不需要创建 `.env`。** 管理员密码和服务地址在首次打开页面时设置，加密密钥由服务自动生成并保存在数据卷。

1. 新建目录并下载完整 Compose：

```sh
mkdir -p kdyzm
cd kdyzm
curl -fL https://raw.githubusercontent.com/zsdd2/kdyzm/main/compose.yaml -o compose.yaml
```

2. 拉取并启动，不需要克隆或编译源码：

```sh
docker compose config --quiet
docker compose up -d --pull always
docker compose ps
curl -f http://127.0.0.1:8787/health
```

健康接口正常返回 `{"ok":true,"serviceId":"…"}` 表示服务已启动，不代表已完成初始化；稳定实例标识供新版App核对局域网入口，不包含业务数据或密钥。

3. 在 NAS / Docker 管理器查看此容器日志，或运行：

```sh
docker compose logs kdyzm
```

找到 `KDYZM_SETUP_CODE=…`，等号后面是自动生成的**一次性初始化码**。它用来防止后台尚未设置时被其他人抢先初始化，不是需要你提前生成的密钥；初始化完成后不能再使用。不要把这段日志公开。

4. 在可信内网打开 `http://服务器内网IP:8787`，按首次设置页面填写：

| 页面项 | 填写方式 |
| --- | --- |
| 一次性初始化码 | 粘贴容器日志中 `KDYZM_SETUP_CODE=` 后的内容 |
| 管理员密码 / 确认密码 | 自己设置12–128字符密码，以后用它登录后台 |
| HTTPS服务地址 | 例如 `https://kd.example.com`，不包含路径；尚未配置域名可先留空 |

提交完成后进入登录页。Cookie加密密钥自动保存，无需填写、复制或在界面中显示。配置和数据库都持久保存在 `/data`；重启和升级不会重置密码或密钥。

如果尚未填写HTTPS服务地址，可以先登录管理账号；生成App绑定码前，到「服务设置」填写。后续也可在设置中修改管理员密码，旧管理会话会立即失效。

飞牛 / Portainer 等管理界面可以直接粘贴 [compose.yaml](compose.yaml) 创建项目，保留数据卷，然后按上述日志和首访步骤操作。端口冲突时只需修改主机端口（映射冒号中间的8787），容器内部端口仍为8787。

## HTTPS与访问地址

网页首次设置可以通过可信内网完成；**App绑定仍要求HTTPS地址**。填写地址不会自动创建域名、申请证书或开启HTTPS，需要使用已有反向代理。

默认监听主机 `0.0.0.0:8787` 方便内网首次访问，不要将明文8787端口映射公网。同机HTTPS反向代理转发到 `127.0.0.1:8787`；代理在另一台设备或容器网络时，转发到可达的主机内网地址，并用防火墙限定访问。代理保留原始 `Host`、`Authorization`、`If-None-Match`、`ETag`，不记录认证头、Cookie或请求体。

可以通过可选 `.env` 设置 `BIND_ADDRESS=127.0.0.1` 限制为同机代理访问，或设置 `PORT=其他端口`；这些不是初始化密钥。

同机 Caddy 的最小站点配置示例：

```caddyfile
parcel.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

本 Compose 不代替现有代理、域名解析或证书配置，也不自动启动模拟订单。

## 后台和 App 绑定

1. 浏览器打开后台，使用首次设置的管理员密码登录。准备绑定App时，确保「服务设置」中的HTTPS地址已经可访问。
2. 在「账号授权」新增家人，在该家人下添加淘宝、拼多多或京东账号及 Cookie。详情中可立即采集、更新登录与调整归属；Cookie 加密保存，不发送给 App。
   后台按包裹进度自动调整采集频率，账号页显示下次采集与当日单独查件统计，详见 [定时与条件采集](PROTOCOL.md#定时与条件采集)。
3. 点击家人的“整组授权”，或在「设备管理」绑定设备，选择一位或多位家人，生成十分钟一次性绑定码或二维码。即使家人当前没有账号也可授权，以后新增自动包含；待归属账号需先分配家人。
4. App 的「我的 → 线上账号」直接扫码、识别相册二维码／文字授权码，或粘贴授权信息、手动输入。先核验服务与授权家人，再确认绑定。只有授权码时需补填服务地址。
5. 账号 Cookie 过期只需在后台详情更新；设备管理可增减家人授权或撤销设备。原有单账号授权单独显示，不会自动扩大为整组授权。

淘宝使用本人 `taobao.com` 登录态 Cookie；拼多多使用 `mobile.yangkeduo.com`，需包含 `PDDAccessToken` 和 `pdd_user_id` 或 `pdduid`。京东使用本人网页版「我的订单」会话的完整 Cookie，需包含 `thor` 或 `light_key` 及一致的 `pin/pt_pin`；仅有手机端 `pt_key` 的 Cookie 尚未验证。不要把 Cookie、管理员 token 或加密密钥发到 Issue、提交或截图中。

## 持久化、升级与备份

数据在命名卷 `kdyzm_kdyzm-data` 的 `/data` 内，包含SQLite数据库和 `service-config.json`（密码hash及Cookie加密密钥）。容器删除重建不会删除该卷；不要执行 `docker compose down -v`，也不要删除配置文件来重置密码。

Compose 默认使用 `latest` 和 `pull_policy: always`。每次执行 `docker compose up -d --pull always`（或管理器中的重新部署/构建）都会检查镜像仓库，拉取通过CI验收的主分支最新镜像；无需手动修改版本号。普通 `docker restart`、`docker compose restart`、`docker compose start` 只启动现有容器，不拉取新版本。管理器若有“拉取最新镜像”选项，请启用；上述CLI命令可显式保证拉取。

`latest` 与 `edge` 跟随每次成功的 `main` 构建，版本标签用于固定部署或回退。发布旧版本标签不会覆盖 `latest`。这不是后台定时自动升级，正在运行的容器只在你重新部署时更新。必须保留完整数据卷，丢失其中的加密密钥会导致旧Cookie无法解密。一个数据卷只供一个服务实例使用。

备份时先 `docker compose stop`，备份完整命名卷及自定义部署配置，然后 `docker compose start`。SQLite包含WAL文件，不能只复制运行中的单个 `.db`。备份含加密密钥，应限制读取权限；恢复先在隔离环境验证，再切换正式服务。

### 从环境变量配置迁移

保留原 `.env` 中的 `PUBLIC_BASE_URL`、`ADMIN_TOKEN`、`COOKIE_ENCRYPTION_KEY` 和原数据卷，再更新镜像。新Compose会继续透传这些值，以旧环境变量模式运行；登录页面输入原 `ADMIN_TOKEN`，设置页显示由部署环境管理。不要删掉旧密钥后尝试重新初始化，这会使旧Cookie无法解密；程序会拒绝在已有数据库缺少密钥时生成新密钥。首次设置模式与旧环境变量模式不能混用。

## 开发和镜像构建

```sh
npm ci
npm test
node scripts/bundle-app-update.mjs
docker build -t kdyzm:smoke .
node scripts/docker-smoke.mjs kdyzm:smoke
```

本地构建使用 Node 24.13.0 或更新版本。主分支构建发布 `latest` 和 `edge`，版本标签可用于固定部署。

`npm run fixture`仅供本机临时模拟，监听127.0.0.1:8787，数据保存在内存且不联系电商平台。正式镜像不含fixture脚本或测试数据。

## 已知边界与许可

平台采集依赖有效的网页登录态。部署后请核对账号状态与 HTTPS 入口。设备接口见 [PROTOCOL.md](PROTOCOL.md)。

采集器参考 [YUNXI-fi/Pickup-Code-Display](https://github.com/YUNXI-fi/Pickup-Code-Display) 提交 `034aad94559e8448644f4670408412ba7222a10d`。保留其完整[非商业许可](LICENSE)和[来源许可副本](licenses/Pickup-Code-Display-LICENSE.txt)，仅用于个人学习、研究及非商业用途，不得商用、转租或打包售卖。公开仓库不改变这些限制。
