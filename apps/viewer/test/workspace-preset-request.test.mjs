import test from 'node:test';
import assert from 'node:assert/strict';
import {presetSaveRequest} from '../workspace-preset-request.mjs';
const provider={id:'node',type:'nodeodm',capabilityFingerprint:'v1'};
const preset={id:'custom',displayName:'Survey',description:'Keep this',enabled:false,providerType:'nodeodm',capabilityFingerprint:'v1',options:{dtm:true,crop:1}};
test('save as creates a separate preset and retains explicit false/zero task values',()=>{
  const request=presetSaveRequest({provider,selectedPreset:preset,overrides:{dtm:false,crop:0},name:' Copy '});
  assert.equal(request.method,'POST');assert.equal(request.body.displayName,'Copy');assert.deepEqual(request.body.options,{dtm:false,crop:0});assert.deepEqual(preset.options,{dtm:true,crop:1});
});
test('explicit update preserves selected preset identity, description and enabled state',()=>{
  const request=presetSaveRequest({provider,selectedPreset:preset,overrides:{crop:2},update:true});
  assert.equal(request.path,'/api/v1/processing/presets/custom');assert.equal(request.method,'PATCH');assert.equal(request.body.description,'Keep this');assert.equal(request.body.enabled,false);assert.equal(request.body.displayName,'Survey');
});
test('missing, built-in and incompatible presets cannot be updated implicitly',()=>{
  for(const selectedPreset of [undefined,{...preset,builtIn:true},{...preset,capabilityFingerprint:'old'}])assert.throws(()=>presetSaveRequest({provider,selectedPreset,update:true}));
  assert.throws(()=>presetSaveRequest({provider,name:''}));assert.throws(()=>presetSaveRequest({name:'Preset'}));
});
test('preset pickers list your presets first and NodeODX built-ins in their own group',async()=>{
  const {presetOptionGroups}=await import('../workspace-preset-request.mjs');
  const html=presetOptionGroups([{id:'standard',displayName:'Standard',builtIn:true},{id:'mine',displayName:'High-res 3D <x>',builtIn:false}],value=>String(value).replace(/</g,'&lt;'));
  assert.match(html,/^<optgroup label="Your presets"><option value="mine">High-res 3D &lt;x>.*<\/optgroup><optgroup label="Built-in \(NodeODX\)"><option value="standard">Standard<\/option><\/optgroup>$/);
  assert.equal(presetOptionGroups([{id:'standard',displayName:'Standard',builtIn:true}],String),'<optgroup label="Built-in (NodeODX)"><option value="standard">Standard</option></optgroup>');
});
