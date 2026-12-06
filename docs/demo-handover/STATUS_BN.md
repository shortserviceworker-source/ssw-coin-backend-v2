
# S.S.W COIN — কাজের হস্তান্তর অবস্থা

## যাচাইকৃত

- Render API চালু হওয়ার লগ পাওয়া গেছে।
- Health endpoint সফল উত্তর দিয়েছে।
- Telegram public settings endpoint fallback URL দিয়েছে।
- সর্বশেষ read-only inspection-এ ৯টি প্রয়োজনীয় টেবিল ও ২টি কলাম অনুপস্থিত ছিল।
- GitHub write attempt-এ HTTP 403 পাওয়া গিয়েছিল।

## GitHub-এ যাচাইকৃত Demo ফাইল

1. README_DEMO.md
2. backup-restore-demo.js
3. report-export-demo.js

## প্রস্তুত Demo

- Report Export: নমুনা তথ্য থেকে CSV তৈরি।
- Backup/Restore: নমুনা JSON ও checksum যাচাই।
- Restore শুধু dry-run; কোনো database পরিবর্তন হয় না।

## এখনো সম্পন্ন নয়

- Live database schema/migrations প্রয়োগ করা হয়নি।
- Login, Admin, User, report queue ও database backup বাস্তবে পরীক্ষা হয়নি।
- ৯টি টেবিল ও ২টি কলামের ঘাটতি সমাধান হয়নি।

## নিরাপত্তা

- Reward বন্ধ থাকবে।
- Payment বন্ধ থাকবে।
- Crypto বন্ধ থাকবে।
- Withdrawal বন্ধ থাকবে।
- Starter SQL সরাসরি live database-এ চালাবেন না।
- আগে schema review ও versioned migration প্রয়োজন।

## প্রকল্প

S.S.W COIN — Demo / Handover Documentation
