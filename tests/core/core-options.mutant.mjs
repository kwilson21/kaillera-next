import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const HARNESS_C = `#include "kn_core_abi.h"
#include "kn_rollback.h"
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
extern int kn_host_bootstrap_init(void); extern int kn_host_load_rom(const uint8_t *d, size_t n); extern int kn_host_step_frame(int h); extern void kn_host_set_early_video(int e); extern void kn_host_deinit(void);
#define CHECK(c, ...) do { if (!(c)) { fprintf(stderr, "F%d ", __LINE__); fprintf(stderr, __VA_ARGS__); exit(1); } } while (0)
typedef bool (*env_t)(unsigned, void *); typedef void (*vr_t)(const void *, unsigned, unsigned, size_t); typedef void (*as_t)(int16_t, int16_t);
typedef size_t (*ab_t)(const int16_t *, size_t); typedef void (*ip_t)(void); typedef int16_t (*is_t)(unsigned, unsigned, unsigned, unsigned);
typedef struct { const char *p; const void *d; size_t s; const char *m; } gi_t; typedef struct { const char *k; const char *v; } rv_t; typedef struct { const char *v; const char *l; } ov_t;
typedef struct { const char *k,*d,*i; ov_t v[128]; const char *def; } o1_t; typedef struct { const char *k,*d,*dc,*i,*ic,*c; ov_t v[128]; const char *def; } o2_t; typedef struct { const void *cats; const o2_t *defs; } v2_t;
static uint8_t g_rd[65536], g_hle[32], g_sv[64]; static uint32_t g_cpu[16], g_hid[KN_HIDDEN_STATE_WORDS];
static bool g_in = false, g_ld = false; static env_t g_env = NULL; static int g_rn = 0, g_sn = 0; static struct { bool en; char c[64]; } g_ch[16];
void retro_set_environment(env_t cb){g_env=cb;} void retro_set_video_refresh(vr_t c){(void)c;} void retro_set_audio_sample(as_t c){(void)c;} void retro_set_audio_sample_batch(ab_t c){(void)c;}
void retro_set_input_poll(ip_t c){(void)c;} void retro_set_input_state(is_t c){(void)c;} void retro_init(void){g_in=true;} void retro_deinit(void){g_in=false;} void retro_unload_game(void){g_ld=false;}
bool retro_load_game(const gi_t *i){return(g_ld=g_in&&i&&i->d&&i->s);} void *retro_get_memory_data(unsigned id){return(g_ld&&id==0u)?g_sv:NULL;} size_t retro_get_memory_size(unsigned id){return(g_ld&&id==0u)?sizeof(g_sv):0u;}
void retro_cheat_reset(void){g_rn+=1;memset(g_ch,0,sizeof(g_ch));} void retro_cheat_set(unsigned i,bool e,const char*c){g_sn+=1;if(i<16u&&c){g_ch[i].en=e;snprintf(g_ch[i].c,64,"%s",c);}}
void retro_run(void){CHECK(g_in&&g_ld,"run");} uint8_t *kn_get_rdram_ptr(void){return g_rd;} uint32_t kn_get_rdram_size(void){return sizeof(g_rd);} void kn_post_rdram_restore(void){} int kn_hle_state_size(void){return 32;}
uint32_t kn_sync_read_cpu(uint8_t *b,uint32_t m){if(!b||m<sizeof(g_cpu))return 0u;memcpy(b,g_cpu,sizeof(g_cpu));return sizeof(g_cpu);} int kn_sync_write_cpu(const uint8_t *b,uint32_t s){if(!b||s!=sizeof(g_cpu))return -1;memcpy(g_cpu,b,sizeof(g_cpu));return 0;}
void kn_pack_hidden_state_impl(uint32_t *o){memcpy(o,g_hid,sizeof(g_hid));} void kn_restore_hidden_state_impl(const uint32_t *i){memcpy(g_hid,i,sizeof(g_hid));} void kn_hle_save_to(uint8_t *b){memcpy(b,g_hle,32);} void kn_hle_restore_from(const uint8_t *b){memcpy(g_hle,b,32);}
void kn_write_controller(int s,int b,int x,int y,int cx,int cy){(void)s;(void)b;(void)x;(void)y;(void)cx;(void)cy;} void kn_set_headless(int e){(void)e;} void kn_set_skip_rdp_replay(int e){(void)e;} void kn_set_skip_audio_output(int s){(void)s;} void kn_set_fb_rdram_copy(int e){(void)e;}
static int eqv(const char *k,const char *e){rv_t v={k,NULL};return g_env(15u,&v)&&v.v&&strcmp(v.v,e)==0;} static int nov(const char *k){rv_t v={k,"x"};return !g_env(15u,&v)&&v.v==NULL;}
int main(void) {
  CHECK(kn_host_bootstrap_init()==0&&g_env!=NULL,"init"); unsigned ver=0u; CHECK(g_env(52u,&ver)&&ver==2u,"v");
  o2_t d2[]={{"mupen64plus-astick-sensitivity","S",0,"I",0,"i",{{"15","15"},{0,0}},"15"},{"mupen64plus-not-astick-sensitivity","N",0,"N",0,"i",{{"keep_me","K"},{0,0}},"keep_me"},{"mupen64plus-v2-opt","V",0,"M",0,"m",{{"v2_def","V"},{0,0}},"v2_def"},{"mupen64plus-v2-first","F",0,"M",0,"m",{{"first_val","F"},{0,0}},0},{0,0,0,0,0,0,{{0,0}},0}};
  v2_t v2={0,d2}; CHECK(g_env(67u,&v2),"67");
  o1_t d1[]={{"mupen64plus-v1-opt","V","I",{{"v1_def","V"},{0,0}},"v1_def"},{0,0,0,{{0,0}},0}}; CHECK(g_env(53u,d1),"53");
  rv_t lv[]={{"mupen64plus-leg","L; optA|optB"},{"mupen64plus-one","O; only"},{0,0}}; CHECK(g_env(16u,lv),"16");
  bool dirty=true; CHECK(g_env(17u,&dirty)&&!dirty,"17a"); kn_host_set_early_video(1); CHECK(g_env(17u,&dirty)&&dirty&&g_env(17u,&dirty)&&!dirty,"17b");
  static const char *const pin[][2]={{"cpucore","pure_interpreter"},{"rdp-plugin","gliden64"},{"rsp-plugin","hle"},{"43screensize","640x480"},{"EnableNativeResFactor","1"},{"NativeResFactor","1"},{"astick-sensitivity","100"},{"astick-deadzone","0"},{"r-cbutton","C1"},{"l-cbutton","C2"},{"d-cbutton","C3"},{"u-cbutton","C4"},{"alt-map","False"},{"pak1","memory"},{"pak2","memory"},{"pak3","memory"},{"pak4","memory"},{"EnableNativeResTexrects","Optimized"},{"EnableTexCoordBounds","True"},{"CorrectTexrectCoords","Force"}};
  for(size_t i=0;i<20;i+=1)CHECK(eqv(pin[i][0],pin[i][1]),"%s",pin[i][0]);
  CHECK(eqv("mupen64plus-astick-sensitivity","100")&&eqv("mupen64plus-astick-deadzone","0")&&eqv("mupen64plus-EnableNativeResFactor","1")&&eqv("mupen64plus-EnableNativeResTexrects","Optimized")&&eqv("mupen64plus-EnableTexCoordBounds","True")&&eqv("mupen64plus-CorrectTexrectCoords","Force")&&eqv("mupen64plus-not-astick-sensitivity","keep_me")&&eqv("mupen64plus-v2-opt","v2_def")&&eqv("mupen64plus-v2-first","first_val")&&eqv("mupen64plus-v1-opt","v1_def")&&eqv("mupen64plus-leg","optA")&&eqv("mupen64plus-one","only"),"cap");
  CHECK(nov("custom-astick-sensitivity")&&nov("nonexistent-var"),"nov");
  rv_t sv={"mupen64plus-astick-sensitivity",0},dv={"mupen64plus-astick-deadzone",0}; CHECK(g_env(15u,&sv)&&g_env(15u,&dv),"sv");
  int sens=atoi(sv.v),dz=atoi(dv.v),x=abs(80)>dz?(80*sens)/100:0,y=abs(-60)>dz?(-60*sens)/100:0;
  CHECK(x==80&&y==-60&&x!=0&&y!=0,"xy");
  uint8_t rom[64]={0x80}; CHECK(kn_host_load_rom(rom,64)==0&&kn_host_is_rom_opened()==0,"ld");
  CHECK(kn_host_cheat_reset()==-1&&kn_host_cheat_set(0u,1,"810A4938 0FF0")==-1&&g_rn==0&&g_sn==0,"pre");
  CHECK(kn_host_step_frame(0)==0&&kn_host_is_rom_opened()==1,"f0");
  CHECK(kn_host_cheat_set(0u,1,0)==-1&&kn_host_cheat_reset()==0&&g_rn==1,"rst");
  static const char *const cs[7]={"810A4938 0FF0","800A4937 00FF","800A4D0B 0002","800A4D0F 0004","800A4D11 0001","800A4D24 0000","810BA9F1 0000+800BA9F3 0000"};
  for(unsigned i=0;i<7u;i+=1u)CHECK(kn_host_cheat_set(i,1,cs[i])==0&&g_ch[i].en&&strcmp(g_ch[i].c,cs[i])==0,"c%u",i);
  CHECK(g_sn==7,"sn"); kn_host_deinit(); CHECK(kn_host_is_rom_opened()==0&&kn_host_cheat_reset()==-1,"de");
  printf("CORE_OPTIONS_PASS stick=(%d,%d) cheats=7\\n",x,y); return 0;
}`;
const SRCS = 'rollback snapshot neural_predictor page_hash telemetry_watch host wasm_bridge'.split(' ');
const CFLAGS = '-std=c11 -O2 -Wall -Wextra -Werror -DKN_LIBRETRO_LINKED=1 -DKN_HAS_LIBRETRO_CHEATS=1'.split(' ');

function compileAndRun(coreDir, label) {
  const w = mkdtempSync(join(tmpdir(), `kn-core-opts-${label}-`));
  try {
    writeFileSync(join(w, 'h.c'), HARNESS_C, 'utf8');
    const cArgs = [
      ...CFLAGS,
      `-I${coreDir}`,
      ...SRCS.map((s) => join(coreDir, `kn_${s}.c`)),
      join(w, 'h.c'),
      '-o',
      join(w, 'h'),
    ];
    const cc = spawnSync('cc', cArgs, { encoding: 'utf8' });
    assert.equal(cc.status, 0, `cc failed (${label}): ${cc.stderr}`);
    const run = spawnSync(join(w, 'h'), [], { encoding: 'utf8' });
    return { exitCode: run.status ?? -1, stdout: (run.stdout ?? '').trim(), stderr: (run.stderr ?? '').trim() };
  } finally {
    rmSync(w, { recursive: true, force: true });
  }
}

function runMutant(from, to, label) {
  const dir = mkdtempSync(join(tmpdir(), `kn-core-opts-${label}-`));
  try {
    for (const e of readdirSync(resolve(ROOT, 'core'), { withFileTypes: true })) {
      if (e.isFile() && ['.c', '.h'].includes(extname(e.name)))
        copyFileSync(join(ROOT, 'core', e.name), join(dir, e.name));
    }
    const hdr = join(dir, 'kn_host_env.h'),
      orig = readFileSync(hdr, 'utf8'),
      mut = orig.replace(from, to);
    assert.notEqual(mut, orig, `Mutant ${label} failed to patch kn_host_env.h`);
    writeFileSync(hdr, mut, 'utf8');
    const res = compileAndRun(dir, label);
    assert.notEqual(res.exitCode, 0, `K4 FAILURE: mutant ${label} was NOT caught`);
    return res.exitCode;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function runCoreOptionsMutantCheck() {
  const clean = compileAndRun(resolve(ROOT, 'core'), 'clean');
  assert.equal(clean.exitCode, 0, `Clean core-options harness failed: ${clean.stderr}`);
  assert.match(clean.stdout, /CORE_OPTIONS_PASS stick=\(80,-60\) cheats=7/);
  return {
    cleanOut: clean.stdout,
    sensExit: runMutant('{"astick-sensitivity", "100"}', '{"astick-sensitivity", "0"}', 'mut-sens'),
    v2Exit: runMutant('if (cmd == 67u)', 'if (cmd == 9967u)', 'mut-cmd67'),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const s = runCoreOptionsMutantCheck();
  console.log(`PASS [K4 core-options]: ${s.cleanOut}; sens="0" RED(${s.sensExit}); cmd67 RED(${s.v2Exit}).`);
}
