export const general = {name:'通用反馈', bands:[
  {min:0,label:'全班',body:'{姓名}家长您好！本次测验得分 {得分}/{满分}。\n{错题反馈}\n{建议}\n随附批改后的试卷，共 {页数} 页。'}
]}
const opening = '{姓名}家长您好，本次英语测验满分{满分}分，孩子的成绩{得分}分。'
export const summer = {name:'英语测验（分档示例）',bands:[
  {min:90,label:'优异档',body:opening+'本次表现优秀，可以尝试拓展阅读。\n{错题反馈}\n{建议}'},
  {min:75,label:'良好档',body:opening+'本次表现良好，建议梳理解题思路，整理易错点。\n{错题反馈}\n{建议}'},
  {min:60,label:'及格档',body:opening+'建议结合批改后的试卷复习词汇和语法，每周复做错题。\n{错题反馈}\n{建议}'},
  {min:0,label:'薄弱档',body:opening+'建议先从短句和基础词汇入手，分步练习。\n{错题反馈}\n{建议}'}
]}

// Synthetic data for the demo and offline regression tests.
export function summerKey() {
  const words = ['school','ocean','sky','forest','river','station','cloud','sun','leaf','field']
  return Array.from({length:85},(_,i)=>({
    id:String(i+1),
    key:i<55?'CDAB'[i%4]:i<65?words[i-55]:i<75?'ABCDKEFGHI'[i-65]:words[i-75]+'s',
    kind:i<55?'choice':'exact',
    max:i<20?1.5:i<40?2:i<55?1:i<65?1.5:1,
    note:''
  }))
}
