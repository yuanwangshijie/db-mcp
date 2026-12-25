# db-mcp

[Model Context Protocol](https://modelcontextprotocol.io) 服务器，把 **PostgreSQL / MySQL / Redis** 接入 AI 客户端（Claude Code、Cursor、CodeBuddy、VS Code 等）。

一个进程可同时连接多个数据库；默认只读，所有业务工具必须传 `connection` 指定连接；支持 SSH 隧道。

## 安装

```bash
npx -y @yuanwangshijie/db-mcp        # 免安装
npm i -g @yuanwangshijie/db-mcp      # 或全局安装
```

环境要求：Node.js >= 18.17。

## 使用

> 备注：示例里的账号、密码、域名都是占位值；密码如果包含 `@ : / ? #` 等特殊字符，需要 percent-encode（如 `p@ss#1` 写成 `p%40ss%231`）。

在 MCP 客户端配置里填写连接，以下两种写法等价，任选其一（同一连接同时配置时以 URL 为基础、逐项变量覆盖）。两个示例都配了 2 个 PostgreSQL、2 个 MySQL、2 个 Redis。

### 示例一：URL 写法

```json
{
  "mcpServers": {
    "db": {
      "command": "npx",
      "args": ["-y", "@yuanwangshijie/db-mcp"],
      "env": {
        "DB_PG1_URL": "postgresql://dbuser:your-password@pg1.example.com:5432/mydb",
        "DB_PG2_URL": "postgresql://dbuser:your-password@pg2.example.com:5432/mydb",
        "DB_MYSQL1_URL": "mysql://appuser:your-password@mysql1.example.com:3306/mydb",
        "DB_MYSQL2_URL": "mysql://appuser:your-password@mysql2.example.com:3306/mydb",
        "DB_REDIS1_URL": "redis://:your-password@redis1.example.com:6379/0",
        "DB_REDIS2_URL": "redis://:your-password@redis2.example.com:6379/0",
        "DB_ALLOW_WRITE": "false",
        "DB_MAX_ROWS": "100"
      }
    }
  }
}
```

### 示例二：逐项变量写法

```json
{
  "mcpServers": {
    "db": {
      "command": "npx",
      "args": ["-y", "@yuanwangshijie/db-mcp"],
      "env": {
        "DB_PG1_TYPE": "postgres",
        "DB_PG1_HOST": "pg1.example.com",
        "DB_PG1_USERNAME": "dbuser",
        "DB_PG1_PASSWORD": "your-password",
        "DB_PG1_DATABASE": "mydb",
        "DB_PG2_TYPE": "postgres",
        "DB_PG2_HOST": "pg2.example.com",
        "DB_PG2_USERNAME": "dbuser",
        "DB_PG2_PASSWORD": "your-password",
        "DB_PG2_DATABASE": "mydb",
        "DB_MYSQL1_TYPE": "mysql",
        "DB_MYSQL1_HOST": "mysql1.example.com",
        "DB_MYSQL1_USERNAME": "appuser",
        "DB_MYSQL1_PASSWORD": "your-password",
        "DB_MYSQL1_DATABASE": "mydb",
        "DB_MYSQL2_TYPE": "mysql",
        "DB_MYSQL2_HOST": "mysql2.example.com",
        "DB_MYSQL2_USERNAME": "appuser",
        "DB_MYSQL2_PASSWORD": "your-password",
        "DB_MYSQL2_DATABASE": "mydb",
        "DB_REDIS1_TYPE": "redis",
        "DB_REDIS1_HOST": "redis1.example.com",
        "DB_REDIS1_PASSWORD": "your-password",
        "DB_REDIS1_DB": "0",
        "DB_REDIS2_TYPE": "redis",
        "DB_REDIS2_HOST": "redis2.example.com",
        "DB_REDIS2_PASSWORD": "your-password",
        "DB_REDIS2_DB": "0",
        "DB_ALLOW_WRITE": "false",
        "DB_MAX_ROWS": "100"
      }
    }
  }
}
```

> 未写的 `PORT`、`SCHEMA` 等使用默认值（PG 默认 `5432`/`public`，MySQL 默认 `3306`/`utf8mb4`，Redis 默认 `6379`）。

### 接入步骤

1. 先跑自检确认链路（TCP → 认证 → 版本）：

```bash
DB_PG1_URL=postgresql://dbuser:your-password@pg1.example.com:5432/mydb \
npx -y @yuanwangshijie/db-mcp doctor
```

2. 在对话里先调 `db_list_connections`，再带 `connection` 调用其他工具。连接名取 `<名称>` 的小写：`pg1`、`pg2`、`mysql1`、`mysql2`、`redis1`、`redis2`。

## 环境变量

### 全局（配一次，所有连接生效）

| 变量 | 默认 | 说明 |
|---|---|---|
| `DB_ALLOW_WRITE` | `false` | 只读 / 可写开关；开启后注册写工具并自动允许全部写操作 |
| `DB_MAX_ROWS` | `100` | 查询默认行数上限，范围 1 ~ 10000；每次调用可用 `maxRows` 覆盖 |
| `DB_MAX_OUTPUT_BYTES` | `65536` | 单次输出字节上限，超出截断 |

### 连接

**URL 写法**：`DB_<名称>_URL=协议://用户:密码@主机:端口/库?参数`

- 协议：`postgresql://`（或 `postgres://`）、`mysql://`、`redis://` / `rediss://`（TLS）
- 密码里的 `@ : / ? #` 必须 percent-encode（如 `p@ss#1` → `p%40ss%231`），工具会自动解码
- 库名：Postgres 不写默认 `postgres`；MySQL 可不写（无默认库，SQL 用 `库名.表名`，表结构工具需传 `schema`）；Redis 路径写库号（如 `/2`）
- 查询参数：`sslmode`、`charset`、`schema`、`timeout_ms`、`db`（Redis 库号）

**逐项变量写法**：

| 变量 | 必填 | 说明 |
|---|---|---|
| `DB_<名称>_TYPE` | 是 | `postgres` / `mysql` / `redis` |
| `DB_<名称>_HOST` | 否 | 默认 `127.0.0.1` |
| `DB_<名称>_PORT` | 否 | 默认 `5432` / `3306` / `6379` |
| `DB_<名称>_USERNAME` | pg/mysql 是 | 用户名 |
| `DB_<名称>_PASSWORD` | pg/mysql 是，redis 否 | 密码 |
| `DB_<名称>_DATABASE` | pg/mysql 是 | 库名 |
| `DB_<名称>_SCHEMA` | 否 | Postgres 默认 schema，默认 `public` |
| `DB_<名称>_REDIS_DB` | 否 | Redis 库号，默认 `0` |
| `DB_<名称>_SSL` | 否 | `true` 开启 TLS 并校验证书；自签证书可在 URL 中传 `sslrootcert=证书路径` |
| `DB_<名称>_CHARSET` | 否 | MySQL 字符集，默认 `utf8mb4` |
| `DB_<名称>_TIMEOUT_MS` | 否 | 连接、查询、写操作和事务默认超时，默认 `15000` |
| `DB_<名称>_POOL_MAX` | 否 | pg/mysql 连接池上限，默认 `10` |

### SSH 隧道（可选，附加在任意连接上）

| 变量 | 说明 |
|---|---|
| `DB_<名称>_SSH_HOST` | 跳板机地址，配置后经跳板机连接目标数据库 |
| `DB_<名称>_SSH_PORT` | 默认 `22` |
| `DB_<名称>_SSH_USERNAME` | 默认 `root` |
| `DB_<名称>_SSH_PASSWORD` / `_SSH_PRIVATE_KEY` | 二选一；私钥支持文件路径或 PEM 内容 |
| `DB_<名称>_SSH_PASSPHRASE` | 私钥口令 |
| `DB_<名称>_SSH_HOST_FINGERPRINT` | 可选，`SHA256:...` 或 hex；省略时使用 `~/.ssh/known_hosts`，未知主机拒绝连接 |

## 工具

### 只读（默认 10 个）

| 工具 | 必填参数 | 说明 |
|---|---|---|
| `db_list_connections` | 无 | 列出连接；唯一不需要 `connection` 的工具 |
| `db_probe` | `connection` | 探活并返回版本 |
| `db_query` | `connection`, `sql` | 只读 SQL（pg/mysql）：SELECT/WITH/SHOW/EXPLAIN/DESCRIBE，单条语句，只读事务执行；可选 `params`/`maxRows`/`timeoutMs` |
| `db_explain` | `connection`, `sql` | 执行计划；可传 `analyze=true`（仅只读语句） |
| `db_list_databases` | `connection` | 列出数据库 |
| `db_list_schemas` | `connection` | pg 列 schema；mysql 返回默认库或全部库 |
| `db_list_tables` | `connection` | 可选 `schema`/`pattern`，返回表/视图及行数估算 |
| `db_describe_table` | `connection`, `table` | 列、主键、索引、外键；可选 `schema` |
| `db_redis_scan` | `connection` | `SCAN` 分页遍历键；可选 `match`/`type`/`cursor`/`count` |
| `db_redis_command` | `connection`, `command` | 单条 Redis 命令；只读模式按白名单限制；`KEYS`、`HGETALL`、大范围读取等需显式传 `allowDangerous=true` |

### 写操作（`DB_ALLOW_WRITE=true` 时追加，自动允许）

| 工具 | 必填参数 | 说明 |
|---|---|---|
| `db_execute` | `connection`, `sql` | 写 SQL：单条或多语句、DDL/DML/RETURNING；可选 `params`、`timeoutMs` |
| `db_transaction` | `connection`, `statements` | `[{sql, params?}]` 单事务执行，失败自动回滚；可选 `timeoutMs` |
| `db_redis_batch` | `connection`, `commands` | `[[cmd, ...args], ...]` 走 `MULTI/EXEC` 原子执行 |

## 说明

- 只读模式：写工具不注册；`db_query` 关键字校验 + 数据库只读事务（pg `BEGIN READ ONLY` / mysql `START TRANSACTION READ ONLY`），并禁止已知会修改会话状态或服务器文件的函数；Redis 仅允许只读白名单命令，高风险的大范围读取需传 `allowDangerous=true`。
- 可写模式：管理员级别，注册写工具并放开 SQL / Redis 全部能力（`SUBSCRIBE` `MONITOR` 等阻塞命令始终拒绝），自动允许所有写操作。
- `params` 透传驱动占位符（pg `$1`、mysql `?`），不做 SQL 拼接。
- 不要把真实的 `mcp.json` / 环境变量配置提交到 git 或发到聊天里；优先给数据库单独建只读账号，确实需要写权限时再配置可写账号；生产库建议只读排查。
