/* kititem.js (kits3 11-20): a write answer { item } also carries the item's fields at the top level. */
(function(){var W=window;if(W.__tao1ItemFlat||!W.fetch)return;W.__tao1ItemFlat=1;var of=W.fetch;
W.fetch=function(i,o){var u=typeof i==='string'?i:(i&&i.url)||'',m=String((o&&o.method)||(i&&i.method)||'GET').toUpperCase(),p=of.apply(this,arguments);
if(!/^(POST|PUT|PATCH)$/.test(m)||!/\/api\//.test(u)||/\/api\/auth\//.test(u)||/__tao1\//.test(u))return p;
return p.then(function(r){if(!r||!r.ok||!/json/i.test(r.headers.get('content-type')||''))return r;
var c=r.clone();return c.json().then(function(b){if(!b||typeof b!=='object'||Array.isArray(b)||!b.item||typeof b.item!=='object'||b.id!==undefined)return r;
var flat=Object.assign({},b.item,b);return new Response(JSON.stringify(flat),{status:r.status,statusText:r.statusText,headers:r.headers})},function(){return r})})}})();
