local d=film.data
local f=film{width=1920,height=1080,fps=60,bpm=120,style='close',from=0,to=120,shutter=.47,samples=12,tail=0,fadeOut=.64,silent=true}
local t=f:take('signal',{width=1410,height=780,scale=2,dark=true,revision='transit-1'})
local file=film.root..'/home/.omp/agent/swarm/'..d.feed..'.swarm'
t:before('plugins fixtures','file open '..string.format('%q',file),'zoom','plugins expect "Swarm Board"','wait 520')
t:at(49.1):click('[data-id="main.body.channel.e'..d.post..'"]'):sync('plugins expect "Delivered to 2 of 63 peers"'):sync('wait 240'):finish(120)
local layers={}
local function add(layer) table.insert(layers,layer) end
local function sheet(name,box,z,alpha,flight)
 add({box=box or {0,0,1410,780},picture=film.root..'/art/'..name..'.png',height=type(z)=='table' and z or {{0,z}},shown=alpha,fly=flight,quiet=true})
end
local function span(a,b,q)
 q=q or .26
 return {{a,0},{a+q,1,'out'},{b-q,1},{b,0,'in'}}
end
local function enter(a,q) return {{a,0},{a+(q or .36),1,'out'}} end
local function fade(b,q) return {{0,1},{b-(q or .36),1},{b,0,'in'}} end
local function rise(name,x,y,w,h,a,b,z)
 sheet(name,{x,y,w,h},{{a,2},{a+.49,z+18},{a+.96,z}},span(a,b,.29),{{a,x,y+45},{a+.55,x,y,'out'}})
end
local function dot(col,x,y,u,v,a,len,size,z,curve)
 local flight={}
 for j=0,12 do
  local q=j/12;local k=curve and q*q*(3-2*q) or q
  table.insert(flight,{a+len*q,x+(u-x)*q-size*.5,y+(v-y)*k-size*.5,'linear'})
 end
 sheet('light'..col,{0,0,size,size},z,span(a,a+len,.10),flight)
end
-- Time is in beats throughout. The same post drives the filmed Tern selection
-- and the editorial cutaway showing all 63 possible inboxes.
local function stage(name,a,b)
 sheet(name,nil,1,span(a,b,.37))
end
local function star(x,y,r,a,b)
 local alpha=span(a,b,.53)
 sheet('corona',{x-2*r,y-2*r,4*r,4*r},1.1,alpha)
 sheet('sun',{x-r,y-r,2*r,2*r},1.2,alpha)
 local v=.46*r
 sheet('planet',{0,0,v,v},4,alpha,{{a,x-1.19*r-v*.5,y+.03*r-v*.5},{b,x+1.07*r-v*.5,y-.31*r-v*.5,'linear'}})
end
sheet('sky',nil,.3,{{0,1},{47.65,1},{48.02,0},{55.69,0},{56.1,1}})
star(705,304,168,-.8,8.18)
sheet('opener',nil,1.7,fade(8,.36))
for i,a in ipairs({.28,1.01,2.02}) do
 sheet('cmd'..(i-1),{80,503,1250,126},6,span(a,({1.04,2.05,8.02})[i],.04))
end
stage('sources',7.77,17.66)
for i=0,2 do rise('src'..i,105,255+150*i,1200,136,8.32+2.64*i,17.55,6) end
stage('team',17.24,26.27)
for i=0,9 do
 local x=(i<5 and 0 or 1);local k=i%5
 local xx=({162,335,508,243,416})[k+1];local yy=k<3 and 350 or 541
 if x==1 then xx=1410-xx end
 local at=17.6+.47*((k*2+3*x)%10)
 sheet('cluster'..i,{xx-75,yy-66,150,144},{{at,3},{at+.42,26},{at+.94,6}},span(at,26.12,.24),
 {{at,630,353},{at+.81,xx-75,yy-66,'out'},{26.12,xx-75,yy-66}})
 for j=0,5 do
  local theta=j*math.pi/3
  dot((6*i+j)%4,xx+54*math.cos(theta),yy+49*math.sin(theta),xx,yy,22.74+.11*j+.05*i,.94,42,9)
 end
end
rise('counter',514,328,381,232,21.76,26.12,9)
stage('fast',25.92,32.24)
stage('ask',31.81,39.35)
rise('finding',100,182,1210,356,32.06,39.22,8)
sheet('head',nil,1,span(39.17,47.91))
rise('excerpt',78,273,402,218,39.05,47.88,4)
sheet('grid0',{483,181,430,400},2,span(39.13,42.34,.3))
sheet('grid1',{483,181,430,400},2,span(41.97,47.88,.35))
dot(1,419,388,696,388,39.75,1.58,95,9)
for i=0,1 do
 local y=320+176*i;local z=42.82+.61*i
 dot(i==0 and 3 or 0,866,y,995,y,z-1.02,1.04,88,9)
 rise('inbox'..i,947,y-74,383,148,z-.19,47.92,9)
end
rise('delivered',60,589,1290,126,43.16,47.91,5)
-- Tern's actual board, focused on the post and its delivery receipt.
add({box={368,336,550,86},radius=9,tint=.025,shown=span(49.12,52.47),height={{49.12,0},{49.74,34},{52.03,34},{52.47,0}}})
add({box={963,305,413,150},radius=10,tint=.025,shown=span(52.24,55.86),height={{52.24,0},{52.93,32},{55.43,32},{55.86,0}}})
stage('thread',55.77,88.27)
local edges={56.02,69.96,76.08,81.94,88}
for j=1,4 do
 local a=edges[j];local b=edges[j+1]
 sheet('edge'..(j-1),{417,5,945,104},4,span(a,b,.17))
 local x=({744,977,511,744})[j];local u=({977,511,744,1210})[j]
 local pulse=a+.37
 if j%2==1 then
  dot(j==1 and 3 or 1,x,42,u,42,pulse,1.43,56,8,true)
 else
  sheet(j==2 and 'light0' or 'light3',{0,0,48,48},8,span(pulse,pulse+1.67,.11),
   {{pulse,x-24,18},{pulse+.16,x-24,-8},{pulse+1.47,u-24,-8},{pulse+1.67,u-24,18}})
 end
end
-- One continuous thread. Only the relevant peer receives the next coloured pulse.
local function chat(key,x,y,a,b,fly)
 sheet(key,{x,y,1040,146},{{a,3},{a+.55,17},{a+1.01,6}},span(a,b,.28),fly or {{a,x,y+53},{a+.5,x,y,'out'}})
end
chat('skeptic',106,153,56.11,75.8,{{56.11,106,217},{56.75,106,153,'out'},{69.77,106,153},{70.55,106,126,'out'},{75.25,106,126},{75.8,106,76}})
dot(3,165,210,328,399,57.94,1.9,78,12,true)
for i=0,1 do
 local x=117+i*613
 sheet('split'..i,{x,364,563,248},5,span(59.55+2.59*i,69.94,.35),{{59.55+2.59*i,x,426},{60.18+2.59*i,x,364,'out'},{69.26,x,364},{69.94,x,240}})
end
rise('missing',60,630,1290,98,64.15,69.96,5)
sheet('ticks',{112,307,1180,120},3,span(69.89,76,.32),{{69.89,112,359},{70.51,112,307,'out'},{75.41,112,307},{76,112,240}})
chat('tester',267,148,70.17,87.99,{{70.17,267,541},{70.79,267,488,'out'},{75.37,267,488},{76.16,267,148,'out'},{88,267,148}})
dot(0,318,541,163,394,74.61,1.79,79,14,true)
chat('search',106,343,76.28,87.99)
dot(1,162,399,316,587,80.35,1.87,79,14,true)
chat('challenge',267,536,82.04,87.99)
stage('plan',87.87,96.2)
dot(4,706,248,405,332,88.19,1.06,73,8,true)
dot(4,706,248,948,332,88.49,1.06,73,8,true)
rise('refined',60,507,1290,98,91.14,96.03,8)
stage('verify',95.83,104.05)
for i,k in ipairs(d.slots) do
 local a=96.51+.396*k
 rise('hit'..(i-1),99+134*k,304,140,253,a,104,4)
end
rise('seven',60,638,1290,98,99.86,104,7)
star(1071,388,221,103.79,112.25)
sheet('answer',nil,4,span(103.8,112.08,.5))
sheet('end',nil,2,enter(112,.75))
for i=0,5 do
 local a=i*math.pi/3-.25
 dot(i%4,1060+185*math.cos(a),388+185*math.sin(a),312+56*math.cos(a),248+56*math.sin(a),111.26,1.35,61,8,true)
end
local cams={}
local function at(b,x,y,z,p,a,h,dim,ease,blur)
 table.insert(cams,{beat=b,look={x,y,h or 0},zoom=z,pitch=p,yaw=a,aperture=blur or 4,ambient=.66,dim=dim or 1,ease=ease or 'inout'})
end
at(0,705,324,1.83,15,-5);at(1.08,603,402,1.44,9,-4,3,1,'out');at(2.03,707,396,1.35,6,-2);at(7.55,707,401,1.4,4,2,2,1,'linear')
at(8.56,663,286,1.46,12,-4);at(11.69,705,347,1.44,9,-2);at(14.47,705,393,1.41,7,3);at(17.07,705,401,1.42,6,3,0,1,'linear')
at(18.24,708,411,1.58,14,-5);at(21.83,705,395,1.34,9,-3);at(25.55,705,395,1.37,6,2,0,1,'linear');at(27.12,705,382,1.41,8,-3);at(31.62,705,390,1.37,8,3,0,1,'linear')
at(32.81,705,364,1.45,12,-4);at(38.61,703,389,1.41,6,1,3,1,'linear')
at(39.85,555,375,1.72,13,-5);at(41.22,568,375,1.69,10,-3,3,1,'linear');at(42.86,705,399,1.4,9,1);at(47.39,705,397,1.39,6,2,3,1,'linear')
at(48.38,705,391,1.34,7,0);at(49,670,377,1.5,10,-1);at(49.85,646,354,2.97,12,-5,30,.65,'out');at(52.03,646,352,3.02,10,-3,28,.69,'linear');at(53.05,1159,353,3.46,15,6,28,.72,'out');at(55.47,1153,351,3.54,13,5,27,.73,'linear')
at(56.65,704,314,1.40,8,-2);at(59.13,705,337,1.39,8,-2,3,1,'linear');at(60.64,704,355,1.39,8,-1);at(63.68,705,380,1.36,5,1);at(68.96,704,387,1.35,4,2,2,1,'linear')
at(70.88,711,372,1.37,7,2);at(75.27,709,374,1.37,6,1,3,1,'linear');at(76.77,705,342,1.39,8,-3);at(80.83,705,352,1.39,7,-2,3,1,'linear');at(82.73,710,382,1.37,6,1);at(87.41,710,386,1.36,5,2,2,1,'linear')
at(88.87,705,326,1.45,11,-4);at(92.15,705,383,1.42,9,-2);at(95.56,705,386,1.41,8,2,1,1,'linear')
at(96.86,705,363,1.42,9,-3);at(100.26,705,392,1.38,5,2);at(103.59,705,397,1.37,5,2,0,1,'linear')
at(104.72,717,390,1.39,7,-4);at(111.46,704,395,1.44,4,3,0,1,'linear');at(112.84,706,389,1.3,0,0,0,1,'out',0);at(120,705,390,1.39,0,0,0,1,'linear',0)
f:shot('signal',0,120,{camera=cams,lifts=layers,rate=1})
return f
