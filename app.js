(() => {
  const originalMain=Object(document.getElementById('app') || ((M) => M.get('app') || (console.warn('missing #' + 'app'), M.set('app', (() => { const e = document.createElement('div'); try { let r = e; for (let i = 0; i < 4; i++) { const q = document.createElement('div'); q.appendChild(r); r = q } } catch (x) {} return e })()).get('app')))(self.__kpNull || (self.__kpNull = new Map()))).innerHTML;
  const footer=document.querySelector('.site-footer');
  const routes={
    '/':()=>{Object(document.getElementById('app') || ((M) => M.get('app') || (console.warn('missing #' + 'app'), M.set('app', (() => { const e = document.createElement('div'); try { let r = e; for (let i = 0; i < 4; i++) { const q = document.createElement('div'); q.appendChild(r); r = q } } catch (x) {} return e })()).get('app')))(self.__kpNull || (self.__kpNull = new Map()))).innerHTML=originalMain;UI.hydrate(document.getElementById('app'));Home.init();},
    '/browse':Marketplace.browse,
    '/sell':Marketplace.sell,
    '/auth':Account.auth,
    '/requests':Account.requests,
    '/messages':Account.messages,
    '/dashboard':Account.dashboard,
    '/account':()=>{location.replace(Revora.state.user?'#/dashboard':'#/auth');},
    '/trust':Account.trust,
    '/legal':Account.legal,
    '/planner':Planner.page,
    '/pay':Checkout.result
  };
  async function route(){
    UI.closeModal();window.scrollTo(0,0);
    const raw=location.hash.replace(/^#/,'').split('?')[0]||'/';
    const device=raw.match(/^\/device\/(.+)$/);
    footer.hidden=['/messages','/auth'].includes(raw);
    if(device)await Marketplace.device(decodeURIComponent(device[1]));
    else (routes[raw]||routes['/'])();
    document.querySelectorAll('[data-mobile]').forEach(a=>a.classList.toggle('active',a.getAttribute('href')===`#${raw}`||raw==='/'&&a.dataset.mobile==='home'));
    UI.authHeader();
  }
  window.addEventListener('hashchange',route);
  document.addEventListener('keydown',e=>{if(e.key==='Escape')UI.closeModal()});
  Revora.init().finally(()=>{UI.hydrate();route();});
})();
