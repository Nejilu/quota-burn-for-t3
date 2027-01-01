import { z } from 'zod';
const percent=z.number().min(0).max(100);
const date=z.string().datetime({offset:true});
const ids=z.array(z.string().min(1).max(200)).max(50);
// How each week's quota is spent. The default waits for the end of the week.
const weeklyParts=z.array(z.object({share:z.number().min(1).max(100),when:z.enum(['start','after','end']),hours:z.number().min(0).max(167).default(0)})).min(1).max(10)
  .refine(v=>v.reduce((n,p)=>n+p.share,0)<=100.0001,'The weekly shares exceed 100%.')
  .refine(v=>['start','end'].every(w=>v.filter(p=>p.when===w).length<2),'Use one share at the start and one before the reset.')
  .default(()=>[{share:90,when:'end',hours:0}]);
// One pair of limits per account, in remaining quota. Conversations, goals, campaigns
// and account changes all use it.
export const policySchema=z.object({paused:z.boolean().default(false),sessionReserve:percent.default(3),weeklyReserve:percent.default(1),windowWeeklyPoints:z.number().min(.1).max(100).default(16),fillMinutes:z.number().min(1).max(300).default(60),anticipationMinutes:z.number().min(0).max(1440).default(60),holdConversations:z.boolean().default(false),weeklyParts});
// Before 0.7, goals and conversations had separate limits. Keep those of conversations
// unless only the others were changed, and keep the goals' weekly reserve out of the plan.
export function mergeLimits(old) {
  if(!['enabled','holdSession','holdWeekly'].some(k=>Object.hasOwn(old,k)))return null;
  const {enabled,holdSession=3,holdWeekly=1,sessionReserve=5,weeklyReserve=10,weeklyParts=[{share:100,when:'end',hours:0}],...rest}=old,order={start:0,after:1,end:2};
  let left=Math.max(1,100-weeklyReserve);
  const parts=[...weeklyParts].sort((a,b)=>order[a.when]-order[b.when]||a.hours-b.hours).map(p=>{const share=Math.min(p.share,left);left-=share;return {...p,share};}).filter(p=>p.share>=1);
  return {...rest,paused:!!rest.paused||enabled===false,sessionReserve:holdSession===3&&sessionReserve!==5?sessionReserve:holdSession,weeklyReserve:holdWeekly,weeklyParts:parts};
}
// `when`: as soon as quota is available, with the account's weekly plan, or in campaigns only.
export const projectSchema=z.object({name:z.string().trim().min(1).max(100),t3ProjectId:z.string().min(1),goal:z.string().min(1).max(24000).refine(v=>v.trim().length>0,'Enter a goal.'),instanceIds:ids.min(1),model:z.string().min(1).max(120),options:z.array(z.object({id:z.string().min(1).max(100),value:z.union([z.string().max(120),z.boolean()])})).max(20).default([]),runtimeMode:z.enum(['approval-required','auto-accept-edits','auto','full-access']).default('approval-required'),maxTurns:z.number().int().min(0).max(100000).default(0),maxMinutes:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),existingThreadId:z.string().max(200).default(''),when:z.enum(['now','plan','campaign']).default('plan')});
export const resetRuleSchema=z.object({mode:z.enum(['never','scheduled','expiring']).default('never'),at:date.nullable().default(null),beforeExpiryHours:z.number().min(0).max(720).default(24),weeklyRemainingAtMost:percent.default(10),maxResets:z.number().int().min(0).max(20).default(1),keepCredits:z.number().int().min(0).max(20).default(0)});
// Blank controls have explicit semantics: no cumulative cap and no end date.
const optionalDate=z.preprocess(v=>v===''?null:v,date.nullish().transform(v=>v??null));
const optionalCap=z.preprocess(v=>v===''?null:v,z.number().min(.1).max(10000).nullish().transform(v=>v??null));
export const campaignSchema=z.object({
  name:z.string().trim().min(1).max(100),mode:z.enum(['immediate','scheduled','pre-reset']),
  accountIds:ids.min(1),projectIds:ids.default([]),startsAt:optionalDate,endsAt:optionalDate,
  maxPoints:optionalCap,
  continueAfterReset:z.boolean().default(false),priority:z.number().int().min(0).max(100).default(70),
  enabled:z.boolean().default(true),resetRule:resetRuleSchema.default(()=>resetRuleSchema.parse({}))
}).transform(v=>({...v,startsAt:v.mode==='immediate'?new Date().toISOString():v.startsAt||new Date().toISOString(),endsAt:v.mode==='immediate'?null:v.endsAt}))
.superRefine((v,c)=>{
  if(v.mode==='pre-reset'&&!v.endsAt)c.addIssue({code:'custom',message:'Choose the planned reset deadline.',path:['endsAt']});
  if(v.endsAt&&Date.parse(v.endsAt)<=Date.parse(v.startsAt))c.addIssue({code:'custom',message:'The end must be after the start.',path:['endsAt']});
  if(v.resetRule.mode==='scheduled'&&!v.resetRule.at)c.addIssue({code:'custom',message:'Choose the reset date.',path:['resetRule','at']});
});
export const defaultPolicy = () => policySchema.parse({});
export const settingsSchema=z.object({mode:z.enum(['observe','active','paused']),pollSeconds:z.number().int().min(30).max(600).default(60)});
