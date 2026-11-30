// tempel.js — tempel ke Google Sheets/Docs tanpa bentrok clipboard antar sesi Cowork (26 Okt 2026).
// Clipboard OS dipakai bersama SEMUA sesi Cowork (dan orang di depan mesin) di satu mesin -> isi bisa tertukar.
//
//   const {kunci,tempel}=require('<rel>/qk/tempel');
//   kunci(__filename,'nama-skrip');      // baris PALING AWAL skrip (sebelum CDP): jalankan ulang skrip di dalam antrean
//                                         // 'clipboard' per mesin (antre.py). Sudah di dalam kunci (ANTRE_CLIPBOARD) -> lewat.
//   await tempel(ev,Input,{text}|{html},{mode});
//     mode 'sintetis'  : ClipboardEvent('paste') + DataTransfer ke .trix-offscreen — clipboard OS TIDAK disentuh.
//                        Kembali {ok,mode,prevented}; prevented=false = handler Sheets tidak jalan (pemanggil boleh jatuh ke 'clipboard').
//     mode 'clipboard' : tulis clipboard OS -> BACA-BALIK & bandingkan -> baru Ctrl/Cmd+V. Wajib di dalam kunci().
//                        (baca-balik lewat pbpaste / Get-Clipboard; OS lain -> tanpa cek, tetap di dalam kunci)
//                        Isi berbeda (ditimpa proses/orang lain) -> tulis ulang maks 2x, lalu lempar Error 'CLIPBOARD-DITIMPA'.
//   ev = (expr, awaitPromise=true) => nilai Runtime.evaluate (userGesture:true); Input = domain CDP Input.
// Sel tujuan dipilih pemanggil (URL #gid&range / Name Box) sebelum tempel(). Verifikasi hasil tetap tugas pemanggil.
const path=require('path');

function kunci(file,label){
  if(process.env.ANTRE_CLIPBOARD)return;                       // induk sudah memegang kunci 'clipboard'
  const py=process.platform==='win32'?'python':'python3';
  const r=require('child_process').spawnSync(py,[path.join(__dirname,'antre.py'),'jalan','clipboard','--label',
    label+' '+(process.env.QK_SESI||'-'),'--',process.execPath,file,...process.argv.slice(2)],{stdio:'inherit'});
  if(r.error){console.log(JSON.stringify({ok:false,error:'antre clipboard: '+r.error.message}));process.exit(1);}
  process.exit(r.status==null?1:r.status);
}

// isi clipboard OS (teks). null = tidak bisa dibaca di OS ini -> tempel tetap jalan di dalam kunci, tanpa cek.
function bacaOS(){
  const cp=require('child_process');
  try{
    if(process.platform==='darwin')return cp.execFileSync('pbpaste',{encoding:'utf8',timeout:5000});
    if(process.platform==='win32')return cp.execFileSync('powershell',['-NoProfile','-Command',
      '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Clipboard -Raw'],{encoding:'utf8',timeout:15000});
  }catch(e){}
  return null;
}

async function tempel(ev,Input,isi,opt={}){
  const mode=opt.mode||'clipboard',html=isi.html!=null,data=html?String(isi.html):String(isi.text);
  const tipe=html?'text/html':'text/plain';
  if(mode==='sintetis'){
    const p=await ev(`(()=>{const t=document.querySelector('.trix-offscreen')||document.activeElement;if(!t)return null;
      const dt=new DataTransfer();dt.setData(${JSON.stringify(tipe)},${JSON.stringify(data)});${html?`dt.setData('text/plain',' ');`:''}
      return !t.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:dt}));})()`,false);
    return {ok:p===true,mode,prevented:p};
  }
  if(!process.env.ANTRE_CLIPBOARD)throw new Error('tempel mode clipboard di luar kunci(): panggil kunci(__filename,label) di awal skrip');
  const MOD=process.platform==='darwin'?4:2;
  // Baca-balik dari sisi OS (navigator.clipboard.read() di robot yang minimized selalu kosong — uji 26 Okt 2026).
  // html: text/plain diisi penanda unik (Sheets memakai text/html bila ada), yang dibandingkan = penanda itu.
  const tanda='qk-tempel:'+process.pid+':'+Date.now().toString(36);
  const harap=(html?tanda:data).replace(/\s+/g,'');
  for(let i=0;i<3;i++){
    await ev(`navigator.clipboard.write([new ClipboardItem({${JSON.stringify(tipe)}:new Blob([${JSON.stringify(data)}],{type:${JSON.stringify(tipe)}})${html?`,'text/plain':new Blob([${JSON.stringify(tanda)}],{type:'text/plain'})`:''}})]).then(()=>'ok')`);
    const os=bacaOS(),cocok=os===null||os.replace(/\s+/g,'')===harap;
    if(cocok){
      await Input.dispatchKeyEvent({type:'rawKeyDown',key:'v',code:'KeyV',windowsVirtualKeyCode:86,modifiers:MOD,commands:['paste']});
      await Input.dispatchKeyEvent({type:'keyUp',key:'v',code:'KeyV',windowsVirtualKeyCode:86,modifiers:MOD});
      return {ok:true,mode,coba:i+1,cek:os!==null};
    }
    await new Promise(s=>setTimeout(s,800));
  }
  throw new Error('CLIPBOARD-DITIMPA: isi clipboard berubah sebelum Ctrl/Cmd+V (proses/orang lain di mesin ini memakai clipboard) — tidak ditempel');
}
// ulangClipboard(file,args,label): jalankan ulang skrip (mis. hanya tab yang gagal ditempel sintetis) dengan
// QK_TEMPEL=clipboard di dalam antrean 'clipboard'. Kembali = JSON baris terakhir stdout anak.
function ulangClipboard(file,args,label){
  const py=process.platform==='win32'?'python':'python3';
  const r=require('child_process').spawnSync(py,[path.join(__dirname,'antre.py'),'jalan','clipboard','--label',
    label+' '+(process.env.QK_SESI||'-'),'--',process.execPath,file,...args],
    {env:Object.assign({},process.env,{QK_TEMPEL:'clipboard'}),encoding:'utf8',stdio:['ignore','pipe','inherit']});
  const line=String(r.stdout||'').trim().split('\n').pop();
  try{return JSON.parse(line);}catch(e){return {ok:false,error:'ulang clipboard: '+(line||('exit '+r.status))};}
}
module.exports={kunci,tempel,ulangClipboard};
