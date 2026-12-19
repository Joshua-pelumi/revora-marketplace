window.Home = {
  async init(){
    const grid=document.getElementById('featured-grid');
    if(window.Planner)Planner.initDemo();
    if(!grid)return;
    grid.innerHTML='<div class="skeleton"></div>'.repeat(4);
    const listings=await Revora.listings();
    grid.innerHTML=listings.slice(0,4).map(UI.productCard).join('');
  }
};
