// Pure helpers for the hub's hackathon list, kept out of the React component so they can be tested directly.
export type HubEvent={id:string;name:string;org:string;category:string;format:string;start:string;end:string;prize:string;tags:string[];eligibility:string;description:string;url?:string;deadline?:string|null;label?:string;mark?:string;color?:string;community?:boolean;featured?:boolean};

export type EventStatus='Ended'|'Upcoming'|'Live';

export function eventStatus(event:Pick<HubEvent,'start'|'end'>,now:number):EventStatus{
  if(Date.parse(event.end)<now)return 'Ended';
  return Date.parse(event.start)>now?'Upcoming':'Live';
}

export type EventQuery={query?:string;category?:string;filter?:string;savedIds?:string[];now:number};

export function filterEvents(events:HubEvent[],{query='',category='All tracks',filter='All hackathons',savedIds=[],now}:EventQuery):HubEvent[]{
  const needle=query.trim().toLowerCase();
  return events.filter(e=>eventStatus(e,now)!=='Ended'
    &&(!needle||`${e.name} ${e.org} ${e.tags.join(' ')}`.toLowerCase().includes(needle))
    &&(category==='All tracks'||e.category===category)
    &&(filter!=='Live now'||eventStatus(e,now)==='Live')
    &&(filter!=='Upcoming'||eventStatus(e,now)==='Upcoming')
    &&(filter!=='Online'||e.format==='Online')
    &&(filter!=='Saved'||savedIds.includes(e.id)));
}

export function sortEvents(events:HubEvent[],sort:string):HubEvent[]{
  const rows=[...events];
  if(sort==='Deadline soon')rows.sort((a,b)=>Date.parse(a.end)-Date.parse(b.end));
  if(sort==='Starting soon')rows.sort((a,b)=>Date.parse(a.start)-Date.parse(b.start));
  return rows;
}

export function viewFromHash(hash:string,ids:string[]):string|null{
  const view=hash.replace(/^#/,'');
  return ids.includes(view)?view:null;
}
