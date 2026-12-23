import assert from 'node:assert/strict';
import test from 'node:test';
import { calendarQuestion, letterDistance } from '../src/lib/calendar-question.js';
import { dayNumber, dayText } from '../src/lib/calendar-repeat.js';

// Monday, December 7, 2026 unless a test says otherwise.
const read = (question, today = '2026-12-07', owner = '') => {
  const plan = calendarQuestion(question, dayNumber(today), owner);
  if (!plan) return null;
  const time = ms => ms === null ? '' : ' ' + String(Math.floor(ms / 3_600_000)).padStart(2, '0') + ':' + String(ms / 60_000 % 60).padStart(2, '0');
  return [plan.kind, dayText(plan.from).slice(5) + (plan.to === plan.from ? '' : '..' + dayText(plan.to).slice(5)) + time(plan.at) + (plan.until === null ? '' : ' to' + time(plan.until)),
    ...(plan.part ? [plan.part] : []), ...(plan.words.length ? [(plan.person ? 'with ' : 'named ') + plan.words.join('+')] : []), ...(plan.soft ? ['soft'] : [])].join(' | ');
};
const table = (rows, today, owner) => { for (const [question, wanted] of rows) assert.equal(read(question, today, owner), wanted, question); };

test('the ways an owner asks what is on a day or a week', () => table([
  ['whats on my calendar today', 'days | 12-07'],
  ["What's on my calendar today?", 'days | 12-07'],
  ['what is on my calendar for today', 'days | 12-07'],
  ['calendar today', 'days | 12-07'],
  ['today calendar', 'days | 12-07'],
  ['today what is on my calendar', 'days | 12-07'],
  ['my calendar for tomorrow', 'days | 12-08'],
  ['show me my schedule for tomorrow please', 'days | 12-08'],
  ['can you tell me what is on my google calendar today', 'days | 12-07'],
  ['what meetings do i have this week', 'days | 12-07..12-13'],
  ['what do i have this week', 'days | 12-07..12-13'],
  ['meetings this week', 'days | 12-07..12-13'],
  ['do i have any meetings tomorrow', 'days | 12-08'],
  ['any meetings today?', 'days | 12-07'],
  ['what appointments do I have on Thursday', 'days | 12-10'],
  ['what does my schedule look like next week', 'days | 12-14..12-20'],
  ['how does my week look', 'days | 12-07..12-13'],
  ['what does my day look like', 'days | 12-07'],
  ['what does tomorrow look like', 'days | 12-08'],
  ["what does the rest of my day look like", 'days | 12-07'],
  ['anything on my calendar friday', 'days | 12-11'],
  ['what am i doing this weekend', 'days | 12-12..12-13'],
  ['who am i meeting with today', 'days | 12-07'],
  ['who am i meeting tomorrow', 'days | 12-08'],
  ['how many meetings do i have today', 'days | 12-07'],
  ['whats on the calendar for dec 10th', 'days | 12-10'],
  ['meetings on 12/10', 'days | 12-10'],
  ['what do i have on 2026-12-15', 'days | 12-15'],
  ['what do i have between monday and wednesday', 'days | 12-07..12-09'],
  ['my agenda for the rest of the week', 'days | 12-07..12-13'],
  ['what do i have the next 3 days', 'days | 12-07..12-09'],
  ['whats left on my calendar today', 'days | 12-07'],
  ['upcoming meetings', 'days | 12-07..12-13'],
  ["what's coming up", 'days | 12-07..12-13'],
  ['what meetings do i have', 'days | 12-07..12-13'],
  ['whats on my calendar', 'days | 12-07..12-13'],
  ['do i have anything scheduled on new years eve', 'days | 12-31'],
  ['whats on for today', 'days | 12-07'],
  ['whats happening tomorrow', 'days | 12-08'],
  ["today's meetings", 'days | 12-07'],
  ["tomorrow's schedule", 'days | 12-08'],
  ['what calls do i have today', 'days | 12-07'],
  ['meetings from dec 10 to dec 14', 'days | 12-10..12-14'],
  ['my calendar december 10-14', 'days | 12-10..12-14'],
  ['what do i have until friday', 'days | 12-07..12-11'],
  ['what is on my calendar the week of december 21', 'days | 12-21..12-27'],
  ['whats on my calendar in january', 'days | 01-01..01-31'],
  ['what time is my first meeting tomorrow', 'days | 12-08'],
  ['when does my last meeting end today', 'days | 12-07'],
  ['were any meetings cancelled today', 'days | 12-07'],
  ['what do we have on wednesday', 'days | 12-09'],
]));

test('the same questions with everyday slips of the finger', () => table([
  ['wats on my calender tomorow', 'days | 12-08'],
  ['whats on my calandar today', 'days | 12-07'],
  ['what meetngs do i have this wk', 'days | 12-07..12-13'],
  ['any appts thurs', 'days | 12-10'],
  ['my scedule for tmrw', 'days | 12-08'],
  ['what do i have wensday', 'days | 12-09'],
  ['am i free thrusday at 2', 'free | 12-10 14:00'],
  ['am i avalable friday', 'free | 12-11'],
  ['when is my nxt mtg w/ dana', 'next | 12-07 | with dana'],
  ['WHATS ON MY CALENDAR TODAY', 'days | 12-07'],
]));

test('a day in the past is the one just gone', () => table([
  ['what did i have yesterday', 'days | 12-06'],
  ['what was on my calendar last week', 'days | 11-30..12-06'],
  ['what was on my calendar on december 1', 'days | 12-01'],
  ['what meetings did i have last thursday', 'days | 12-03'],
  ['what meetings did i have on friday', 'days | 12-04'],
  ['did i have a meeting with dana last week', 'days | 11-30..12-06 | with dana'],
  ['who was in the meeting yesterday', 'days | 12-06'],
]));

test('"next Thursday" is the one in next week, and the nearer one is kept to name it', () => {
  table([['what do i have next thursday', 'days | 12-17'], ['what do i have this thursday', 'days | 12-10'], ['what do i have thursday', 'days | 12-10']]);
  assert.equal(calendarQuestion('what do i have next thursday', dayNumber('2026-12-07')).nearer, dayNumber('2026-12-10'));
  assert.equal(calendarQuestion('what do i have next monday', dayNumber('2026-12-11')).nearer, undefined, 'only one reading is left on a Friday');
  table([['what do i have next week monday', 'days | 12-14'], ['what do i have on monday of next week', 'days | 12-14'], ['what do i have thursday next week', 'days | 12-17'],
    ['what do i have this week on thursday', 'days | 12-10'], ['what did i have last week thursday', 'days | 12-03'], ['am i free tuesday morning next week', 'free | 12-15 | morning']]);
  table([['what do i have next monday', 'days | 12-14'], ['what do i have friday', 'days | 12-11'], ['meetings this week', 'days | 12-07..12-13']], '2026-12-11');
  table([['this weekend', null], ['what am i doing this weekend', 'days | 12-12..12-13'], ['whats on my calendar this week', 'days | 12-07..12-13'],
    ['whats on my calendar next week', 'days | 12-14..12-20']], '2026-12-13');
});

test('a person, a company or a subject', () => table([
  ['do I have a meeting with Dana tomorrow?', 'days | 12-08 | with dana'],
  ['is dana on my calendar this week', 'days | 12-07..12-13 | with dana'],
  ['am i meeting dana this week', 'days | 12-07..12-13 | with dana'],
  ['do i have plans with dana this weekend', 'days | 12-12..12-13 | with dana'],
  ['what board meetings do i have this month', 'days | 12-01..12-31 | named board'],
  ['meetings about the harbor project this week', 'days | 12-07..12-13 | named harbor+project'],
  ['when is my meeting with dana this week', 'days | 12-07..12-13 | with dana'],
]));

test('the next one', () => table([
  ['when is my next meeting', 'next | 12-07'],
  ['whats my next meeting', 'next | 12-07'],
  ['next meeting', 'next | 12-07'],
  ["what's next on my calendar", 'next | 12-07'],
  ['whats next today', 'next | 12-07'],
  ['when is my next meeting with dana', 'next | 12-07 | with dana'],
  ['next meeting with Dana Reyes', 'next | 12-07 | with dana+reyes'],
  ["When's my next meeting with Dr. Patel?", 'next | 12-07 | with patel'],
  ["when's my next meeting with Siobhan O'Hara", 'next | 12-07 | with siobhan+ohara'],
  ['when do i meet with dana next', 'next | 12-07 | with dana'],
  ['when do i meet dana next', 'next | 12-07 | with dana'],
  ['when am i meeting dana', 'next | 12-07 | with dana'],
  ['when am i seeing the accountant', 'next | 12-07 | with accountant | soft'],
  ['when is my meeting with dana', 'next | 12-07 | with dana'],
  ['do i have a meeting with dana', 'next | 12-07 | with dana'],
  ['when is my next call with dana', 'next | 12-07 | with dana'],
  ['when is my dentist appointment', 'next | 12-07 | named dentist'],
  ['what time is my dentist appointment', 'next | 12-07 | named dentist'],
  ['when is my next dentist appointment', 'next | 12-07 | named dentist'],
  ['when is the board meeting', 'next | 12-07 | named board'],
  ['when is my lunch with dana', 'next | 12-07 | with dana'],
  ['when is my next lunch', 'next | 12-07 | named lunch'],
  ['who is my next meeting with', 'next | 12-07'],
  ['where is my next meeting', 'next | 12-07'],
  ['when is my haircut', 'next | 12-07 | named haircut | soft'],
  ['when is my next flight', 'next | 12-07 | named flight | soft'],
]));

test('the last one', () => table([
  ['when did i last meet with dana', 'last | 12-07 | with dana'],
  ['when did i last meet dana', 'last | 12-07 | with dana'],
  ['when was my last meeting with dana', 'last | 12-07 | with dana'],
  ['last meeting with dana', 'last | 12-07 | with dana'],
  ['when was the last time i met with dana reyes', 'last | 12-07 | with dana+reyes'],
  ['when did i last see dr patel', 'last | 12-07 | with patel | soft'],
  ['how long has it been since i met with dana', 'last | 12-07 | with dana'],
  ['when did we last meet with the accountant', 'last | 12-07 | with accountant'],
  ['when was my last dentist appointment', 'last | 12-07 | named dentist'],
  ['when was my last meeting', 'last | 12-07'],
]));

test('whether a time is free', () => table([
  ['am i free thursday at 2', 'free | 12-10 14:00'],
  ['Am I free Thursday at 2pm?', 'free | 12-10 14:00'],
  ['am i free at 2 on thursday', 'free | 12-10 14:00'],
  ['thursday at 2 am i free', 'free | 12-10 14:00'],
  ['am i free thursday at 9:30', 'free | 12-10 09:30'],
  ['am i free thursday at 14:00', 'free | 12-10 14:00'],
  ['am i free thursday from 2 to 4', 'free | 12-10 14:00 to 16:00'],
  ['am i free thursday 2-4pm', 'free | 12-10 14:00 to 16:00'],
  ['am i free thursday 10 to 12', 'free | 12-10 10:00 to 12:00'],
  ['am i free thursday after 3', 'free | 12-10 15:00 to 24:00'],
  ['am i free thursday before noon', 'free | 12-10 00:00 to 12:00'],
  ['am i free at noon tomorrow', 'free | 12-08 12:00'],
  ['am i free thursday', 'free | 12-10'],
  ['am i available tomorrow morning', 'free | 12-08 | morning'],
  ['am i busy friday afternoon', 'free | 12-11 | afternoon'],
  ['am i free tonight', 'free | 12-07 | evening'],
  ['am i free tonight at 7', 'free | 12-07 19:00 | evening'],
  ['is thursday at 2 open', 'free | 12-10 14:00'],
  ['do i have time thursday at 2', 'free | 12-10 14:00'],
  ['do i have anything at 2 on thursday', 'free | 12-10 14:00'],
  ['do i have anything at 3 today', 'free | 12-07 15:00'],
  ['can i meet with dana thursday at 2', 'free | 12-10 14:00'],
  ['do i have any conflicts tomorrow at 10', 'free | 12-08 10:00'],
  ['when am i free this week', 'free | 12-07..12-13'],
  ['when am i free', 'free | 12-07..12-13'],
  ['any free time tomorrow for me', 'free | 12-08'],
  ['whats my availability next week', 'free | 12-14..12-20'],
]));

test('the way an assistant repeats the question, with the date written out', () => table([
  ['What meetings and events are on my calendar today, Monday December 7, 2026?', 'days | 12-07'],
  ['What is on my calendar today (Monday, December 7, 2026)? Include times and attendees.', 'days | 12-07'],
  ["Today is Monday, December 7, 2026. What's on my calendar today?", 'days | 12-07'],
  ['List all of my calendar events for Thursday December 10 2026 in America/Phoenix time', 'days | 12-10'],
  ['What is on my calendar next Thursday, December 10?', 'days | 12-10'],
  ['What events do I have on my calendar for the week of December 7, 2026?', 'days | 12-07..12-13'],
  ['calendar for the week of the 14th', 'days | 12-14..12-20'],
  ['calendar events for 2026-12-07 to 2026-12-13', 'days | 12-07..12-13'],
  ["Hey Claude, what's on my calendar today?", 'days | 12-07'],
]));

test('more ways to say it', () => table([
  ['good morning, what do i have today', 'days | 12-07'],
  ['walk me through my day tomorrow', 'days | 12-08'],
  ['what else do i have today', 'days | 12-07'],
  ['am i doing anything saturday', 'days | 12-12'],
  ['what are my plans for saturday', 'days | 12-12'],
  ['hows my week looking', 'days | 12-07..12-13'],
  ['whats my first meeting', 'next | 12-07'],
  ['whats my first meeting tomorrow', 'days | 12-08'],
  ['is my meeting with dana still on', 'next | 12-07 | with dana'],
  ['when is my next meeting with will', 'next | 12-07 | with will'],
  ['when is my next one on one with dana', 'next | 12-07 | with dana'],
  ['when did i last visit dana', 'last | 12-07 | with dana | soft'],
  ['when was my last visit', 'last | 12-07 | named visit'],
  ['meetings with dana last year', 'days | 01-01..12-31 | with dana'],
  ['is my afternoon free', 'free | 12-07 | afternoon'],
  ['is my morning open tomorrow', 'free | 12-08 | morning'],
  ['am i free in the afternoon on thursday', 'free | 12-10 | afternoon'],
  ['free thursday at 2?', 'free | 12-10 14:00'],
  ['does thursday at 2 work for me', 'free | 12-10 14:00'],
  ['whats my 2pm', 'free | 12-07 14:00'],
  ['who am i meeting at 2 today', 'free | 12-07 14:00'],
  ['how busy is tomorrow', 'free | 12-08'],
  ['how much free time do i have tomorrow', 'free | 12-08'],
  ['find a free slot on thursday', 'free | 12-10'],
  ['am i double booked thursday', 'days | 12-10'],
  ['do i have any conflicts this week', 'days | 12-07..12-13'],
]));

test('what a time is for, and what a meeting is about', () => table([
  ['am i free thursday at 2 for the budget review', 'free | 12-10 14:00'],
  ['am i free for the harbor inspection on thursday', 'free | 12-10'],
  ['am i free for an hour tomorrow', 'free | 12-08'],
  ['what slots are free for a call next week', 'free | 12-14..12-20'],
  ['what times are open friday', 'free | 12-11'],
  ['busy tomorrow?', 'free | 12-08'],
  ['do i have a meeting about payroll this week', 'days | 12-07..12-13 | named payroll'],
  ['when is my call about the contract', 'next | 12-07 | named contract'],
  ['when do i meet with dana about the lease', 'next | 12-07 | with dana+lease'],
  ['do i have a meeting about the lease with dana tomorrow', 'days | 12-08 | with dana+lease'],
]));

test('everyday ways to ask about the day itself', () => table([
  ['schedule?', 'days | 12-07..12-13'],
  ['anything this afternoon?', 'days | 12-07 | afternoon'],
  ['when am i done today', 'days | 12-07'],
  ['what time does my day start tomorrow', 'days | 12-08'],
  ['where do i need to be today', 'days | 12-07'],
  ['where do i have to be at 3', 'free | 12-07 15:00'],
  ['whats on deck today', 'days | 12-07'],
  ['give me an overview of my calendar this week', 'days | 12-07..12-13'],
  ['summarize my calendar for tomorrow', 'days | 12-08'],
  ['how long until my next meeting', 'next | 12-07'],
  ['when did dana and i last meet', 'last | 12-07 | with dana'],
  ['when did me and dana reyes last meet', 'last | 12-07 | with dana+reyes'],
  ['do dana and i have a meeting this week', 'days | 12-07..12-13 | with dana'],
  ['who is my 2 o\'clock with', 'free | 12-07 14:00'],
  ['can you check if i am free thursday at 2', 'free | 12-10 14:00'],
]));

test('a night is that evening, and the day may come first', () => table([
  ['what do i have wednesday night', 'days | 12-09 | evening'],
  ['am i free friday night', 'free | 12-11 | evening'],
  ['am i free tomorrow night at 8', 'free | 12-08 20:00 | evening'],
  ['friday nite plans', 'days | 12-11 | evening'],
  ['did i have anything last night', 'days | 12-06 | evening'],
  ['what was i doing last tuesday', 'days | 12-01'],
  ['what do i have over the weekend', 'days | 12-12..12-13'],
  ['am i free over the weekend', 'free | 12-12..12-13'],
  ['whats going on over the next 3 days', 'days | 12-07..12-09'],
  ['do i have anything early tomorrow', 'days | 12-08'],
  ['am i free for lunch thursday', 'free | 12-10'],
  ['tomorrow what do i have', 'days | 12-08'],
  ['next week whats on', 'days | 12-14..12-20'],
  ['friday what am i doing', 'days | 12-11'],
  ['what did we spend over the weekend', null], ['who won over the weekend', null], ['today what did i spend', null], ['friday payroll', null],
  ['how did sales look over the weekend', null], ['yesterday what did we talk about', null],
]));

test('days counted from now', () => table([
  ['what do i have a week from thursday', 'days | 12-17'],
  ['am i free 2 weeks from friday at 3', 'free | 12-25 15:00'],
  ['what do i have two days from now', 'days | 12-09'],
  ['what do i have in the next couple of days', 'days | 12-07..12-08'],
  ['what do i have in the next 3 days', 'days | 12-07..12-09'],
  ['what do i have next week', 'days | 12-14..12-20'],
  ['am i free in the next week', 'free | 12-07..12-13'],
  ['what do i have this coming week', 'days | 12-07..12-13'],
  ['anything this coming monday', 'days | 12-14'],
  ['what did i have in the last week', 'days | 11-30..12-06'],
  ['what did i have this past week', 'days | 11-30..12-06'],
  ['do i have anything the week after next', 'days | 12-21..12-27'],
  ['what do i have next month', 'days | 01-01..01-31'],
  ['what do i have in the next month', 'days | 12-07..01-05'],
  ['what do i have in 2 months', 'days | 02-01..02-28'],
  ['what is due in 6 months', null], ['loan balance in 6 months', null],
]));

test('a weekday with its date, a time without a day, and how long until', () => table([
  ['what do i have on monday the 14th', 'days | 12-14'],
  ['am i free on friday the 11th at 2', 'free | 12-11 14:00'],
  ['what do i have at 3', 'free | 12-07 15:00'],
  ['where is my 3 oclock', 'free | 12-07 15:00'],
  ['how long do i have until my next meeting', 'next | 12-07'],
  ['how much time do i have before my meeting with dana', 'next | 12-07 | with dana'],
  ['what do i have later in the week', 'days | 12-07..12-13'],
  ['how much time do i have before the lease ends', null], ['what do i owe at 3', null],
]));

test('asking to see the calendar, and the many other things one can ask to see', () => table([
  ['can i see my calendar for today', 'days | 12-07'],
  ['can i see my meetings today', 'days | 12-07'],
  ['let me see what i have tomorrow', 'days | 12-08'],
  ['show me what i have on friday', 'days | 12-11'],
  ['i want to see my calendar for next week', 'days | 12-14..12-20'],
  ['i need to see my week', 'days | 12-07..12-13'],
  ['open my calendar', 'days | 12-07..12-13'],
  ['what does my calendar say about friday', 'days | 12-11'],
  ['let me see if i am free thursday at 2', 'free | 12-10 14:00'],
  ['can i see dana thursday at 2', 'free | 12-10 14:00'],
  ['when can i call dana', 'free | 12-07..12-13'],
  ['can i take a call at 3', 'free | 12-07 15:00'],
  ['what classes do i have this week', 'days | 12-07..12-13 | soft'],
  ...['can i see my balance today', 'could we see our spending this month', 'can we see the lease this week', 'let me see what we spent today', 'show me this week',
    'show me when the lease ends', 'open the lease', 'are we open friday', 'when do we open friday', 'when did i open my business checking account', 'when did we open the new store',
    'what did we see last month', 'what do we see coming up', 'missed calls today', 'where is the meeting agenda', 'what happened with the project event on monday',
    'mesa coffee', 'tax class', 'founder call', 'weekly sync', 'did we meet our goal this month', 'did we meet budget last month', 'when will we meet our sales target',
    'do we meet the loan requirements', 'show me my settings', 'can i reschedule my meeting tomorrow', 'do i have anything with dana'].map(question => [question, null]),
]));

test('a few words that could be about anything wait for an event of that name', () => table([
  ['dentist appointment', 'next | 12-07 | named dentist | soft'],
  ['meeting with dana', 'next | 12-07 | with dana | soft'],
  ['where is the workshop', 'next | 12-07 | named workshop | soft'],
  ['when is the conference', 'next | 12-07 | named conference | soft'],
  ['do i have any interviews', 'next | 12-07 | named interview | soft'],
  ['do i see dana this week', 'days | 12-07..12-13 | with dana | soft'],
  ['did we see growth this month', 'days | 12-01..12-31 | with growth | soft'],
  ['when will i see a profit', 'next | 12-07 | with profit | soft'],
  ['when are we meeting dana', 'next | 12-07 | with dana | soft'],
  ['whats coming up with the harbor project', 'next | 12-07 | with harbor+project | soft'],
  ['what do i have with dana this week', 'days | 12-07..12-13 | with dana | soft'],
  ['what is happening with my loan this week', 'days | 12-07..12-13 | with loan | soft'],
  ['when am i having lunch with dana', 'next | 12-07 | with dana | soft'],
  ['conference in march', 'days | 03-01..03-31 | named conference | soft'],
  ['do i have anything planned with dana', 'next | 12-07 | with dana'],
  ['did i meet with dana', 'last | 12-07 | with dana'],
  ['any lunch meetings this month', 'days | 12-01..12-31 | named lunch'],
  ['is my dentist appointment still on', 'next | 12-07 | named dentist'],
  ['when is my next conference', 'next | 12-07 | named conference'],
  ['did i meet dana last week', 'days | 11-30..12-06 | with dana'],
]));

test('how full a day is, and which parts of a week are free', () => table([
  ['is there room on my calendar thursday', 'free | 12-10'],
  ['is there time for a call tomorrow', 'free | 12-08'],
  ['how packed is my week', 'free | 12-07..12-13'],
  ['is my day full', 'free | 12-07'],
  ['do i have a busy day tomorrow', 'free | 12-08'],
  ['do i have friday off', 'days | 12-11'],
  ['am i working saturday', 'days | 12-12'],
  ['would i be free thursday afternoon', 'free | 12-10 | afternoon'],
  ['which days are free next week', 'free | 12-14..12-20'],
  ['which afternoons am i free next week', 'free | 12-14..12-20 | afternoon'],
  ['when is my next free afternoon', 'free | 12-07..12-13 | afternoon'],
  ['can i call the accountant tomorrow at 10', 'free | 12-08 10:00'],
  ...['is there room in the budget for a new hire this month', 'do we have room in the budget', 'is my storage full', 'is the account paid in full', 'what days are we open next week',
    'what is free this week', 'what are the open items this week', 'any free samples this week', 'can i call the loan', 'can we do the deal this week'].map(question => [question, null]),
]));

test('before, after and since a day or a time', () => table([
  ['what do i have before friday', 'days | 12-07..12-10'],
  ['what do i have after thursday', 'days | 12-11..12-24'],
  ['what do i have after christmas', 'days | 12-26..01-08'],
  ['when do i meet with dana after christmas', 'days | 12-26..01-08 | with dana'],
  ['meetings with dana since november', 'days | 11-01..12-07 | with dana'],
  ['what meetings have i had since thursday', 'days | 12-03..12-07'],
  ['anything after lunch today', 'free | 12-07 13:00 to 24:00'],
  ['am i free before lunch on friday', 'free | 12-11 00:00 to 12:00'],
  ['am i free after work on thursday', 'free | 12-10 17:00 to 24:00'],
  ['whats my next meeting after this', 'next | 12-07'],
  ['what do i have after this', 'days | 12-07'],
  // A word that turns the question around is never taken for a name.
  ['whats my next meeting after dana', null], ['what meetings do i have without dana', null], ['do i have anything after the budget review', null],
  ['what meetings do i have not on zoom', null],
]) ?? assert.equal(calendarQuestion('what do i have after this', dayNumber('2026-12-07')).rest, true));

test('the weeks around the holidays', () => table([
  ['what does the first week of january look like', 'days | 01-01..01-07'],
  ['whats on my calendar the last week of december', 'days | 12-25..12-31'],
  ['what do i have the week after christmas', 'days | 12-26..01-01'],
  ['what do i have the week before christmas', 'days | 12-18..12-24'],
  ['am i free the week between christmas and new years', 'free | 12-25..01-01'],
  ['do i have calls between christmas and new year', 'days | 12-25..01-01'],
  ['what do i have in the new year', 'days | 01-01..01-31'],
  ['am i off on christmas', 'days | 12-25'],
  ['what did we decide the week before christmas', null], ['what did we spend the week after christmas', null],
]));

test('the longer way an assistant writes the same question', () => table([
  ['What meetings or events are scheduled for today, Monday, December 7, 2026?', 'days | 12-07'],
  ['What calendar events, meetings, or appointments do I have today (2026-12-07)?', 'days | 12-07'],
  ['List all calendar events scheduled for December 10, 2026', 'days | 12-10'],
  ['Show my calendar for this week (Dec 7\u201313, 2026)', 'days | 12-07..12-13'],
  ['What meetings do I have this week, Monday December 7 through Sunday December 13, 2026?', 'days | 12-07..12-13'],
  ['What meetings do I have next week (Mon Dec 14 - Sun Dec 20)?', 'days | 12-14..12-20'],
  ['What is on my calendar for the week of Monday, December 14, 2026?', 'days | 12-14..12-20'],
  ['What events are on my calendar today? Include start and end times and who is attending.', 'days | 12-07'],
  ['What are my meetings for the week of December 14 2026, with times and participants?', 'days | 12-14..12-20'],
  ['meetings today 2026-12-07 America/Phoenix', 'days | 12-07'],
  ['Do I have any calendar conflicts on Thursday, December 10 at 2:00 PM?', 'free | 12-10 14:00'],
  ['When did I last meet with Dana (most recent meeting before December 7, 2026)?', 'last | 12-07 | with dana'],
  ['Today is December 7, 2026. When did I last meet with Dana Reyes?', 'last | 12-07 | with dana+reyes'],
  ['When was the most recent meeting with Dana Reyes as of December 7, 2026?', 'last | 12-07 | with dana+reyes'],
  ['What was the date of my last in-person meeting with Dana Reyes?', 'last | 12-07 | with dana+reyes'],
  ['Upcoming meetings with Dana Reyes after December 7, 2026', 'next | 12-07 | with dana+reyes'],
]));

test('the owner named in the third person is still the owner, and nobody else is', () => {
  table([
    ["What is on Jane's calendar today?", 'days | 12-07'], ['What meetings does Jane Fixture have this week?', 'days | 12-07..12-13'],
    ["When is Jane's next meeting with Dana?", 'next | 12-07 | with dana'], ['Is Jane free Thursday at 2pm?', 'free | 12-10 14:00'],
    ["What's on the owner's calendar today?", 'days | 12-07'], ['when is my next meeting with jane', 'next | 12-07 | with jane'],
    ['meeting with jane next week', 'days | 12-14..12-20 | with jane'], ['is jane on my calendar this week', 'days | 12-07..12-13 | with jane'],
    ['what meetings does dana have this week', null], ['what is on danas calendar today', null], ['is dana free thursday at 2', null],
  ], undefined, 'Jane Fixture');
  table([["what is on silas' calendar today", 'days | 12-07'], ["what is on Silas's calendar today", 'days | 12-07']], undefined, 'Silas');
  table([['what is on the harbor calendar today', null], ['when is my next meeting with harbor', 'next | 12-07 | with harbor']], undefined, 'Harbor Dental Group LLC');
  table([['when will i see dana', 'next | 12-07 | with dana | soft'], ['when is my next meeting with will', 'next | 12-07 | with will']], undefined, 'Will May');
});

test('questions that only look like calendar questions keep their own reading', () => {
  for (const question of [
    'what payments do i have this week', 'what invoices are due this week', 'how much did i spend today', 'how much do i have today',
    'what do i have in my account today', 'what do i have in savings', 'what is the payment schedule for the loan', 'amortization schedule',
    'what is on my schedule c', 'schedule k-1 for 2025', 'schedule 1 income', 'calendar year 2025 revenue', 'what was calendar quarter 3 revenue',
    'what did we discuss in the meeting with dana', 'what was my last meeting with dana about', 'summarize my meeting with dana yesterday',
    "what did dana say in yesterday's meeting", 'notes from my last meeting', 'agenda for the board meeting', 'what was decided in the meeting today',
    'how was my meeting with dana', 'was the meeting recorded', 'what happened in the meeting yesterday', 'action items from this week',
    'when was my last call with dana', 'last zoom with dana', 'when did i last talk to dana', 'what did we talk about on my last call',
    'schedule a meeting with dana tomorrow', 'schedule lunch thursday', 'book a meeting for thursday at 2', 'cancel my meeting tomorrow',
    'add lunch with dana to my calendar', 'move my 3pm to friday', 'can you schedule a call with dana this week', 'reschedule my meeting tomorrow',
    'did i get any emails about the meeting today', 'what emails came in today', 'find the email about the calendar invite',
    'what do i have to do today', "what's on my to do list today", 'what should i do today', 'what happened today', 'what did i do yesterday',
    'is my calendar connected', 'when was my calendar last loaded', 'is my calendar up to date', 'why is my calendar empty today',
    'is the bank open today', 'what is open today', 'is dana free thursday at 2', 'am i free to spend 5000 this month',
    'when is my next payment due', 'when is my next payroll', 'when is my lease up', 'when is rent due', 'when is my tax return due',
    'what day is it today', 'what time is it', 'what is the latest from dana', 'when is thanksgiving', 'what meetings has dana had this week',
    'who did i meet at the conference', 'did dana show up to the meeting yesterday', 'call center costs this week', 'what was the total for the event last month',
    'what do i have on dana', 'do i have plans for the kitchen remodel', 'what are my open invoices', 'whats new today', 'today', 'hello', '', '   ',
    'what is my net worth today', 'who is dana', 'what did the calendar app cost last month', 'meetings with dana or lee this week',
    'whats on my calendar today and did the invoice get paid', 'when was my first meeting with dana', 'hows this month looking', 'whats open today',
    'what was the call about yesterday', 'when did i last meet with dana about the lease', 'any openings for a new hire this week', 'is the budget free for review',
    'what hours is the store open friday', 'any openings at the clinic thursday', 'what did dana and i discuss', 'when does the lease start', 'when is the lease over',
    'did me and dana agree on the price', 'summarize my meetings this week', 'what do i have after dinner', 'free thursday parking', 'dana this week',
    'how are we doing this week', 'how many events are on my calendar', 'what was the conflict with dana about', 'what is going on with my bank', 'x'.repeat(300), 'when is my next meeting ' + 'with dana '.repeat(30),
  ]) assert.equal(read(question), null, question);
  assert.equal(calendarQuestion(undefined, 0), null);
  assert.equal(calendarQuestion('do i have any conflicts this week', 0).clash, true);
});

test('no sentence takes long to read', () => {
  const began = performance.now();
  for (const part of ['include all the start and end times ', 'dana and i and ', 'monday december 7 to ', 'meeting or event or ', 'when is my next ', '7 - 8 - ', 'the owner s ', '§a is §b ']) {
    calendarQuestion(('what is on my calendar ' + part.repeat(20)).slice(0, 240), 20794, 'Jane Fixture');
    calendarQuestion(part.repeat(20).slice(0, 239) + 'x', 20794, 'Jane Fixture');
  }
  assert.ok(performance.now() - began < 1000);
});

test('one letter off counts once, also when two letters changed places', () => {
  assert.equal(letterDistance('firday', 'friday', 2), 1);
  assert.equal(letterDistance('stephanie', 'stefanie', 2), 2);
  assert.equal(letterDistance('dana', 'dana', 1), 0);
  assert.equal(letterDistance('meeting', 'melting', 2), 1);
  assert.equal(letterDistance('dana', 'harbor', 2), 3);
});
