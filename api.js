window.Revora = (() => {
  const prefix = 'revora_';
  const read = (key, fallback) => { try { const v = JSON.parse(localStorage.getItem(prefix + key)); return v ?? fallback; } catch { return fallback; } };
  const write = (key, value) => localStorage.setItem(prefix + key, JSON.stringify(value));
  const state = { user: read('user', null), remote: false };
  const uid = kind => `${kind}-${Date.now()}-${Math.random().toString(36).slice(2,7)}`;

  async function request(path, options = {}) {
    let response;
    try { response = await fetch(path, {headers:{'Content-Type':'application/json',...(options.headers||{})},...options}); }
    catch { const error = new Error('Cannot reach REVORA right now. Check your connection and try again.'); error.status = 0; throw error; }
    const data = await response.json().catch(() => ({}));
    if (!response.ok && [404, 502, 503, 504].includes(response.status) && !data.error) { const error = new Error('The REVORA sign-in service is not available right now. Please try again shortly.'); error.status = response.status; throw error; }
    if (!response.ok) { const e0 = data.error; const error = new Error((e0 && e0.message) || (typeof e0 === 'string' && e0) || data.message || 'Something went wrong. Please try again.'); error.status = response.status; throw error; }
    return data;
  }
  async function init() {
    try {
      const me = await request('/api/auth/me');
      state.user = me.user || (me.id && me.email ? me : null);
      state.remote = true;
      if (state.user) write('user', state.user);
      else write('user', null);
    } catch (error) {
      if (error.status === 401) state.remote = true;
      else state.user = read('user', null);
    }
    return state.user;
  }
  function localCollection(name) { return read(name, []); }
  // The database stores field names in lower case (listingid); the page uses camelCase (listingId).
  const READONLY = ['id','createdAt','verified','inspected','verificationStatus','mine','sellerId','photos'];
  function toServer(values){const o={};for(const [k,v] of Object.entries(values||{})){if(READONLY.includes(k)||v===undefined)continue;o[k.toLowerCase()]=v;}return o;}
  const CAMEL={listingid:'listingId',sellerid:'sellerId',conversationid:'conversationId',lastmessage:'lastMessage',lastmessageat:'lastMessageAt',paymentstatus:'paymentStatus',commissionrate:'commissionRate',handoverat:'handoverAt',handoverdeadline:'handoverDeadline',completedat:'completedAt',verificationstatus:'verificationStatus',orderid:'orderId',safetywarning:'safetyWarning',phoneconfirmed:'phoneConfirmed',idconfirmed:'idConfirmed',selfieconfirmed:'selfieConfirmed',photocount:'photoCount',created_at:'createdAt',updated_at:'updatedAt'};
  function fromServer(row){if(!row||typeof row!=='object')return row;const o={};for(const [k,v] of Object.entries(row))o[CAMEL[k]||k]=v;if(o.id!=null)o.id=String(o.id);return o;}
  const itemsOf=data=>(data.items||data.rows||data.data||(Array.isArray(data)?data:[]));
  async function collection(name) {
    if (state.remote && state.user) {
      try {
        const data = await request(`/api/${name}?page_size=100`);
        const items = itemsOf(data).map(fromServer);
        write(name, items); return items;
      } catch (error) {
        if (error.status === 401) { state.user = null; write('user', null); throw error; }
        console.warn('Using saved offline activity', error);
      }
    }
    return localCollection(name);
  }
  async function create(name, values) {
    if (state.remote && state.user) {
      // Saved to the database so it appears on every device signed in to this account.
      const saved = await request(`/api/${name}`,{method:'POST',body:JSON.stringify(toServer(values))});
      return fromServer(saved.item || saved);
    }
    if (state.remote) {
      // Signed out: the server decides (a guest may post a request; listings and orders need an account).
      const saved = await request(`/api/${name}`,{method:'POST',body:JSON.stringify(toServer(values))});
      return fromServer(saved.item || saved);
    }
    const row = {...values,id:values.id||uid(name.slice(0,3)),createdAt:new Date().toISOString()};
    const rows = localCollection(name); rows.unshift(row); write(name,rows); return row;
  }
  async function update(name, id, values) {
    if (state.remote && state.user) {
      const saved = await request(`/api/${name}/${id}`,{method:'PATCH',body:JSON.stringify(toServer(values))});
      return fromServer(saved.item || saved);
    }
    const rows = localCollection(name); const index = rows.findIndex(r=>r.id===id);
    if(index>=0){rows[index]={...rows[index],...values};write(name,rows);return rows[index];}
    return {...values,id};
  }
  async function register(name,email,password) {
    if (location.protocol.startsWith('http')) {
      try {
        const data = await request('/api/auth/register',{method:'POST',body:JSON.stringify({name,email,password})});
        state.user=data.user||(data.id&&data.email?data:null);
        if(!state.user)throw new Error('Your account was created, but sign-in did not start. Please sign in.');
        state.remote=true;write('user',state.user);return state.user;
      } catch(error) { throw error instanceof TypeError ? new Error('Could not reach the server. Check your connection and try again.') : error; }
    }
    if(!name.trim()||!/^\S+@\S+\.\S+$/.test(email)||password.length<8)throw new Error('Use your name, a valid email and a password of at least 8 characters.');
    const user={id:uid('user'),name:name.trim(),email:email.trim(),verified:false};state.user=user;write('user',user);return user;
  }
  async function login(email,password) {
    email=String(email||'').trim().toLowerCase();password=String(password||'');
    if (location.protocol.startsWith('http')) {
      try {
        let data;
        try{data=await request('/api/auth/login',{method:'POST',body:JSON.stringify({email,password})});}
        catch(err){if(err.status===401&&password!==password.trim())data=await request('/api/auth/login',{method:'POST',body:JSON.stringify({email,password:password.trim()})});else throw err;}
        state.user=data.user||(data.id&&data.email?data:null);
        if(!state.user)throw new Error('Sign-in did not start. Please try again.');
        state.remote=true;write('user',state.user);return state.user;
      }
      catch(error){throw error instanceof TypeError?new Error('Could not reach the server. Check your connection and try again.'):error;}
    }
    const saved=read('user',null);
    if(saved&&saved.email===email){state.user=saved;return saved;}
    throw new Error('We could not sign you in. Check your details or create an account.');
  }
  async function logout(){if(state.remote)try{await request('/api/auth/logout',{method:'POST'});}catch{}if(state.remote)write('user',null);state.user=null;}
  function requireAuth(){if(!state.user){sessionStorage.setItem('revora_return',location.hash);location.hash='#/auth';return false;}return true;}
  function savedIds(){return read('saved',[])}
  function toggleSaved(id){const ids=savedIds();const exists=ids.includes(id);write('saved',exists?ids.filter(x=>x!==id):[...ids,id]);return !exists;}
  // Shared catalogue: every published listing from every seller, from the database (not this browser).
  async function marketListings(){
    try{const data=await request('/api/market/listings');return itemsOf(data);}
    catch(error){console.warn('Could not load listings',error);return [];}
  }
  async function listings(){const live=await marketListings();return [...live.filter(x=>x.status==='published'||!x.status),...REVORA_DATA.listings];}
  async function myListings(){return (await marketListings()).filter(x=>x.mine);}
  async function listing(id){
    const demo=REVORA_DATA.listings.find(x=>x.id===id);if(demo)return {...demo,photos:demo.photos||[demo.image]};
    try{const data=await request(`/api/market/listings/${encodeURIComponent(id)}`);return data.item||null;}catch{return null;}
  }
  async function requests(){const own=await collection('requests');return [...own.filter(x=>x.status==='published'||!x.status),...REVORA_DATA.requests.filter(d=>!own.some(x=>x.id===d.id))];}
  return {state,init,request,collection,create,update,register,login,logout,requireAuth,savedIds,toggleSaved,listings,myListings,listing,requests,read,write,uid};
})();
