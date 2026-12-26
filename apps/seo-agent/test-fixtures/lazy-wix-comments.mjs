import http from 'node:http';
let submissions=[];
const server=http.createServer(async(req,res)=>{
  if(req.url==='/health'||req.url==='/results'){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify({ok:true,submissions}));}
  if(req.method==='POST'&&req.url==='/submit'){let body='';for await(const chunk of req)body+=chunk;submissions.push(JSON.parse(body));res.setHeader('Content-Type','application/json');return res.end('{"ok":true}');}
  const absent=req.url.includes('absent');
  res.setHeader('Content-Type','text/html; charset=utf-8');
  res.end(`<!doctype html><meta name="generator" content="Wix.com Website Builder"><title>异步评论区验收</title><style>body{font:18px system-ui;margin:40px}article{height:1800px}.ProseMirror{min-height:110px;border:1px solid #999;padding:20px}button{padding:12px}#mount{min-height:30px}</style><main data-hook="post-page-root"><h1 data-hook="post-title">项目资料管理与协作</h1><article data-hook="post-description">本地验收文章：讨论如何管理项目资料、团队任务与信息共享。</article><section id="mount">评论模块等待进入视口</section></main><footer style="height:700px">页尾</footer><script>
  const mount=document.querySelector('#mount');
  new IntersectionObserver((entries,observer)=>{if(!entries.some(e=>e.isIntersecting))return;observer.disconnect();${absent ? '' : `setTimeout(()=>{
    mount.innerHTML='<div data-hook="comment-box comment-box-top"><button data-hook="comment-box-placeholder">Write a comment...</button></div><div data-hook="top-level-comment-list">'+Array.from({length:180},(_,i)=>'<div data-hook="comment-content">历史评论 '+i+'<button>Reply</button></div>').join('')+'</div>';
    const box=mount.firstElementChild;
    box.querySelector('button').onclick=()=>{box.innerHTML='<div class="tiptap ProseMirror" contenteditable="true" role="textbox" aria-label="Rich text editor"></div><button data-hook="primary-btn" type="button">Publish</button>';
      box.querySelector('button').onclick=async()=>{const content=box.querySelector('[contenteditable]').innerText;await fetch('/submit',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({content})});const notice=document.createElement('div');notice.setAttribute('role','status');notice.innerText='Your submission has been received';document.body.append(notice);box.remove();};
    };
  },800);`}
  }).observe(mount);
</script>`);
});
server.listen(4189,'127.0.0.1',()=>console.log('异步 Wix 评论验收站运行正常：http://127.0.0.1:4189'));
