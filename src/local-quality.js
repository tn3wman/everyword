import {qualityProvider} from './quality-provider.js';
import {modelRuntime,modelParallelism,qualityModel,EXTERNAL_MODEL} from './model-runtime.js';

const names={en:'English',es:'Spanish',fr:'French',ar:'Arabic',ja:'Japanese',zh:'Chinese','zh-Hant':'Traditional Chinese',pt:'Portuguese',tr:'Turkish',ru:'Russian',ko:'Korean',th:'Thai',it:'Italian',de:'German',vi:'Vietnamese',ms:'Malay',id:'Indonesian',fil:'Filipino',hi:'Hindi',pl:'Polish',cs:'Czech',nl:'Dutch',km:'Khmer',my:'Burmese',fa:'Persian',gu:'Gujarati',ur:'Urdu',te:'Telugu',mr:'Marathi',he:'Hebrew',bn:'Bengali',ta:'Tamil',uk:'Ukrainian',bo:'Tibetan',kk:'Kazakh',mn:'Mongolian',ug:'Uyghur',yue:'Cantonese'};

export function localQualityProvider({baseURL}={}){
  const model=baseURL?EXTERNAL_MODEL:qualityModel(),runtime=modelRuntime({baseURL});
  const inference=qualityProvider({baseURL:runtime.endpoint,concurrency:modelParallelism(),model:model.name,modelRevision:model.hash});
  const languages=Object.entries(names).map(([code,name])=>({code,name}));
  return {
    type:'local',name:model.name,
    cacheKey:inference.cacheKey,
    translate:inference.translate,
    start:runtime.start,
    endpoint:runtime.endpoint,
    async warm(){await runtime.start();},
    status(){const status=runtime.status();return {...status,languages,loaded:status.ready?languages.map(({code})=>({source:'en',target:code})):[]};},
    close:runtime.close
  };
}
