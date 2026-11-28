# DAWNLAND · 여명의 대륙 (아이돌 키우기) — 월드 서버

게임 화면(`public/index.html`)과 실시간 월드 서버(`server.js`)를 한 번에 띄우는 패키지입니다.
외부 라이브러리가 하나도 없어서 `npm install` 없이 Node.js 18 이상만 있으면 실행됩니다.

## 이 서버가 하는 일

| 기능 | 설명 |
|---|---|
| 게임 제공 | `https://내도메인/` 으로 접속하면 게임이 열리고, 같은 주소의 `/ws` 로 자동 연결됩니다 |
| 설치형 앱 (PWA) | `manifest.webmanifest`, `sw.js`, 아이콘을 함께 제공합니다. https 주소로 접속하면 브라우저의 '앱 설치' 또는 '홈 화면에 추가'로 설치되고, 한 번 접속한 뒤에는 인터넷 없이도 혼자 하는 모드로 실행됩니다 |
| 실시간 동기화 | 같은 사냥터에 있는 다른 유저의 캐릭터 위치·의상·칭호가 보입니다 |
| 전체 채팅 · 월드 공지 | 채팅과 강화 성공·보스 토벌 같은 소식이 모든 접속자에게 전달됩니다 |
| 서버 랭킹 | 접속했던 모든 유저의 전투력·레벨·최고 인챈트를 서버가 기록해 15초마다 내려보냅니다 (`data/rank.json`) |
| 클라우드 저장 | 설정 → 클라우드 저장. 접속 중에는 2분마다 자동 저장됩니다 (`data/saves/`) |
| 운영자 공지 | `POST /admin/notice?key=ADMIN_KEY` 로 보낸 문장이 전체 공지로 뜹니다 |
| 권위 월드 (1단계) | 필드 몬스터·필드 보스·레이드 보스의 위치, AI, HP, 사망, 리스폰, 보스 출현 타이머를 서버가 계산합니다. 같은 사냥터의 유저는 같은 몬스터를 보고 함께 잡고, 보스 기여도는 서버가 집계합니다 |
| 정식 로그인 | 아이디·비밀번호 가입과 로그인 (scrypt 해시, 10회 실패 시 15분 잠금). 다른 기기에서 로그인하면 서버 저장 데이터를 불러옵니다 (`data/accounts.json`) |
| 우편함 · 친구 선물 | 운영자 우편(전체·개인), 친구 선물 하루 1회 (`data/mail.json`) |
| PvP 아레나 | 유저 전투 카드 저장, 레이팅이 가까운 상대 매칭, 승패에 따라 양쪽 레이팅 갱신 (`data/arena.json`) |
| 보호 장치 | 초당 메시지 제한, 채팅 1초·피드 2.5초 간격 제한, 몬스터 피해 보고 1회 상한·초당 예산 검사, 입력값 길이·범위 검사, 우편 보상 아이템 목록 검사, 최대 동시 접속 제한, 30초 하트비트 |

## 1. 내 컴퓨터에서 바로 실행

```bash
cd dawnland-server
node server.js
# 브라우저에서 http://localhost:8080 접속
```

탭이나 브라우저를 두 개 열고 각각 다른 캐릭터로 들어가면 서로의 캐릭터와 채팅이 보입니다.

## 2. 인터넷에 올리기

### 방법 A — Render (가장 쉬움, 무료 플랜 있음)
1. 이 폴더를 GitHub 저장소에 올립니다.
2. Render → **New → Web Service** → 저장소 선택
3. Runtime: **Node**, Build Command: 비워 둠, Start Command: `node server.js`
4. Environment 에 `ADMIN_KEY` (공지용 비밀번호) 추가
5. 배포가 끝나면 `https://서비스이름.onrender.com` 으로 접속

> 무료 플랜은 재시작 시 디스크가 초기화됩니다. 저장 데이터를 유지하려면 유료 플랜의 **Persistent Disk** 를 `/data` 에 붙이고 `DATA_DIR=/data` 를 설정하세요. 무료 플랜은 15분 동안 접속이 없으면 잠들었다가 다음 접속 때 30초쯤 걸려 깨어납니다.

### 방법 B — Fly.io (Docker, 볼륨으로 저장 유지)
```bash
fly launch --no-deploy            # 앱 이름 지정, Dockerfile 자동 인식
fly volumes create dawnland_data --size 1
# fly.toml 에 아래 추가
# [mounts]
#   source = "dawnland_data"
#   destination = "/data"
fly secrets set ADMIN_KEY=원하는비밀번호
fly deploy
```

### 방법 C — 내 서버(VPS)
```bash
# Node 18+ 설치 후
git clone <저장소> && cd dawnland-server
ADMIN_KEY=비밀번호 PORT=8080 node server.js
# 상시 실행은 pm2 권장
npm i -g pm2 && ADMIN_KEY=비밀번호 pm2 start server.js --name dawnland && pm2 save
```
HTTPS 와 WebSocket 을 위해 nginx 를 앞에 둡니다.
```nginx
server {
  server_name game.example.com;
  location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_read_timeout 120s;
  }
}
```
그다음 `sudo certbot --nginx -d game.example.com` 으로 무료 인증서를 붙이면 `wss://` 로 연결됩니다.

## 3. 운영

공지 보내기:
```bash
curl -X POST "https://내도메인/admin/notice?key=ADMIN_KEY" --data-binary "오늘 밤 9시 점검합니다"
```
우편 보내기 (전체 유저, 14일간 수령 가능):
```bash
curl -X POST "https://내도메인/admin/mail?key=ADMIN_KEY" \
  --data-binary '{"to":"*","title":"점검 보상","text":"기다려 주셔서 감사합니다","rw":{"adena":5000,"pet_capsule":1},"days":14}'
```
특정 유저에게는 `"to":"캐릭터이름"`. 보상 키는 `adena` 또는 게임 아이템 ID(`scroll_weapon`, `pet_capsule`, `mat_core` 등, `gamedata.json`의 `items` 목록)만 허용됩니다.

상태 확인: `https://내도메인/health` → `{"ok":true,"online":12,"uptime":3600,"auth":true}`

환경 변수:

| 이름 | 기본값 | 설명 |
|---|---|---|
| `PORT` | 8080 | 대부분의 호스팅이 자동으로 넣어 줍니다 |
| `DATA_DIR` | `./data` | 랭킹·클라우드 저장 위치 |
| `ADMIN_KEY` | 없음 | 비워 두면 공지 API 가 꺼집니다 |
| `MAX_CLIENTS` | 500 | 동시 접속 상한 |
| `BOSS_FIRST` | 없음 | 테스트용. 서버 시작 후 첫 필드 보스가 나오기까지 초 |

## 4. 게임 업데이트하는 법

게임 본체는 `public/index.html` 파일 하나이고, 앱 설치용 파일(`manifest.webmanifest`, `sw.js`, `icon-*.png`)이 같은 폴더에 있습니다.

사냥터 배경 그림은 `public/bg/` 폴더의 WebP 파일입니다 (라운지 `lounge.webp`, 사냥터 `z1`~`z6.webp`). 같은 이름으로 바꿔 넣으면 그림만 교체됩니다. 걸을 수 있는 영역·입구·보스 위치는 `index.html`의 `ZONE_ART` 표에서 그림 비율(0~1)로 정하고, 바꾼 뒤에는 `tools/export-gamedata.py`를 다시 실행하세요.

**설치된 앱에 새 버전을 보내려면 `public/sw.js` 맨 위의 `VERSION` 숫자를 하나 올리세요.** 그래야 이미 설치한 유저의 앱이 캐시를 비우고 새 파일을 받습니다.

게임은 `public/index.html` 파일 하나입니다. 새 버전 파일로 교체한 뒤 GitHub 에 올리면 Render·Fly 가 자동으로 다시 배포합니다.

몬스터 체력·공격력이나 사냥터 구성을 바꿨다면, 올리기 전에 서버용 수치 파일도 다시 뽑아야 서버 몬스터가 같은 수치를 씁니다.
```bash
pip install playwright && python3 tools/export-gamedata.py   # gamedata.json 갱신
```
`gamedata.json` 이 없으면 서버는 몬스터 판정을 끄고, 게임은 예전처럼 각 브라우저가 몬스터를 계산합니다.
유저의 진행 상황은 브라우저 저장소와 서버 클라우드 저장(같은 도메인 기준)에 남기 때문에 업데이트해도 유지됩니다.

## 5. 알아 둘 한계와 다음 단계

- **권위 월드는 1단계입니다.** 몬스터의 위치·HP·사망·보스 타이머는 서버가 정하지만, 내가 주는 피해와 내가 받는 피해는 아직 브라우저가 계산해 보고합니다. 서버는 한 번에 줄 수 있는 피해 상한과 초당 피해 예산(전투력 기준)으로 과도한 값을 깎지만, 완전히 막으려면 다음 단계에서 서버가 직접 피해를 계산해야 합니다.
- **인스턴스(게이트 던전·무한의 탑·보스 러시·아레나)는 각 브라우저에서 돌아갑니다.** 기록은 랭킹으로 서버에 올라가지만 검증은 하지 않습니다.
- 아레나 상대는 실제 유저의 전투 카드(능력치 스냅샷)를 AI가 조종합니다. 실시간 1:1 대전은 아닙니다.
- 계정은 아이디·비밀번호 방식입니다. 비밀번호 찾기(이메일 인증)와 소셜 로그인은 다음 단계로 추천합니다. HTTPS(wss) 환경에서 운영해야 비밀번호가 안전하게 전송됩니다.
- 저장소는 JSON 파일입니다. 동시 접속이 수백 명을 넘으면 SQLite·PostgreSQL 로 바꾸는 것이 좋습니다. `server.js`의 `store()` 부분만 바꾸면 됩니다.
