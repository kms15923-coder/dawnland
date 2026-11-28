"""public/index.html 에서 몬스터·사냥터 수치를 뽑아 gamedata.json 을 만든다.
사용: python3 tools/export-gamedata.py   (playwright + chrome 필요)
게임 밸런스를 바꾼 뒤 서버에 올리기 전에 한 번 실행하면 서버 몬스터 수치가 클라이언트와 맞춰진다."""
import asyncio, json, os, sys
from playwright.async_api import async_playwright
ROOT=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
JS="""(()=>{const T=__T,M={},Z={};
 for(const id in T.MONSTERS){const d=T.MONSTERS[id],s=T.monStats(id);M[id]={name:d.name,lv:d.lv,zone:d.zone,hp:s.hp,atk:Math.round(s.atk*10)/10,def:Math.round(s.def*10)/10,speed:d.speed,range:d.range,atkInt:d.atkInt,agg:!!d.agg,ranged:!!d.ranged,proj:d.proj||null,boss:!!d.boss,raid:!!d.raid,adds:d.adds||null,scale:d.look.scale||1}}
 for(const z of T.ZONES)if(z.id>0){const A=T.ZONE_ART&&T.ZONE_ART[z.id];Z[z.id]={w:z.w,h:z.h,spawns:z.spawns,boss:z.boss||null,area:A?A.area:null,entry:A&&A.entry?A.entry:null,lair:A&&A.lair?A.lair:null}}
 const BF={};for(const z of T.ZONES)if(z.boss)BF[z.id]=T.BAL.bossFirst(z.id);
 return{version:1,tile:40,monsters:M,zones:Z,bossFirst:BF,bossRespawn:T.BAL.bossRespawn,items:Object.keys(T.ITEMS)}})()"""
async def main():
    async with async_playwright() as p:
        b=await p.chromium.launch(executable_path=os.environ.get('CHROME','/usr/bin/google-chrome'),args=['--no-sandbox'])
        pg=await b.new_page();await pg.goto('file://'+os.path.join(ROOT,'public','index.html'));await pg.wait_for_timeout(500)
        gd=await pg.evaluate(JS);await b.close()
    open(os.path.join(ROOT,'gamedata.json'),'w').write(json.dumps(gd,ensure_ascii=False,separators=(',',':')))
    print('gamedata.json:',len(gd['monsters']),'monsters,',len(gd['zones']),'zones,',len(gd['items']),'items')
asyncio.run(main())
