/** Metadata-only checkpoint format shared by enrollment and the Outlook reader. */
export const OUTLOOK_CURSOR_FORMAT='outlook-delta-v1';
export const initialOutlookCursor=()=>JSON.stringify({v:1,folder:0,links:[null,null,null],folderIds:[null,null,null],pending:null,
 sequence:0,rebaselines:0,attachmentsOmitted:false});
