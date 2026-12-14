import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {onboardingMilestones,runPhase,type Checkpoint} from '../generation/onboarding-progress.js';

test('onboarding verifies all expected work and reports parallel checkpoints independently',async t=>{
 const root=await mkdtemp(join(tmpdir(),'narrivoy-progress-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const story=join(root,'bundle','stories','story-001');
 await mkdir(story,{recursive:true});
 await writeFile(join(root,'bundle','source-manifest.json'),JSON.stringify({stories:[{id:'story-001'}]}));
 await writeFile(join(story,'production.json'),JSON.stringify({sections:[{
  illustrations:[{id:'cover'}],cues:[{kind:'sound',id:'bell'},{kind:'music',id:'ending'}],
 }]}));
 const config={sourceLanguage:'en',narrations:[{language:'en',persona:'one'},{language:'es',persona:'two'}]};
 const state:Record<string,Checkpoint>={
  extract:{status:'complete'},'source-manifest':{status:'complete'},'story-001/metadata/approval':{status:'complete'},
  'story-001/media/section-0001/image-cover':{status:'complete'},
  'story-001/media/section-0001/sound-bell':{status:'complete'},
  'story-001/media/section-0001/music-ending':{status:'running'},
  'story-001/narration/en/one/assembled':{status:'complete'},
  'story-001/narration/es/two/section-0001-passage-001':{status:'running'},
 };
 const progress=await onboardingMilestones(root,config,state,true);
 assert.equal(progress.translation.state,'done');
 assert.equal(progress.voice.state,'running');
 assert.equal(progress.voice.detail,'1 of 2 checkpoints completed.');
 assert.equal(progress.music.state,'running');
 assert.equal(progress.mix.state,'waiting');
 assert.equal(progress.bundle.state,'waiting');
 assert.equal(runPhase(state,true),'running');

 state['story-001/narration/es/two/section-0001-passage-001']={status:'blocked',pendingSunoDownloadIds:['preview-take']};
 const paused=await onboardingMilestones(root,config,state,false);
 assert.equal(paused.voice.state,'approval');
 assert.equal(paused.music.state,'blocked');
 assert.equal(runPhase(state,false),'awaiting-approval');
});

test('blocked production plans retain actionable findings from current and older runs',async()=>{
 const config={sourceLanguage:'en'};
 const approval='story-001/metadata/approval';
 const state:Record<string,Checkpoint>={
  [approval]:{status:'blocked',error:'metadata rejected after review of the third fix'},
  'story-001/metadata/revision-2/review-0001':{status:'complete',findings:['Previous finding.']},
  'story-001/metadata/revision-3/review-0002':{status:'complete',findings:['Restore the scene ending.']},
  'story-001/metadata/revision-3/review-0001':{status:'complete',findings:['Correct the Spanish translation.']},
  'story-002/metadata/revision-4/review-0001':{status:'complete',findings:['Finding for a different story.']},
 };
 const plan=async()=> (await onboardingMilestones('.',config,state,false)).plan;
 assert.deepEqual((await plan()).findings,['Correct the Spanish translation.','Restore the scene ending.']);

 state[approval]={status:'blocked',error:'Production plan still needs changes.',findings:['Restore the missing dialogue.']};
 assert.deepEqual((await plan()).findings,['Restore the missing dialogue.']);

 state[approval]={status:'failed',error:'Animated shot end phrase occurs multiple times.'};
 assert.deepEqual(await plan(),{state:'blocked',detail:'Animated shot end phrase occurs multiple times.'});
});
