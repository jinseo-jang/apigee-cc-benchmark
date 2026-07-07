#!/bin/bash
cd /home/user/gcp-handson/apigee-cc-benchmark/repo/load-test
pkill -9 -f token-server.py 2>/dev/null
sleep 1
setsid nohup python3 token-server.py --port 8080 > token-server.log 2>&1 < /dev/null &
exit 0
