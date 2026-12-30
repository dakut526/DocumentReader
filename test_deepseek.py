"""Offline DeepSeek translation and provider routing tests."""
import os
import runpy
import unittest
from pathlib import Path
from unittest.mock import patch

import requests
import deepseek_translate as ds


class DeepSeekTests(unittest.TestCase):
    def setUp(self):
        env=patch.dict(os.environ, {'DEEPSEEK_API_KEY':''})
        env.start()
        self.addCleanup(env.stop)
        patcher=patch.object(requests,'post')
        self.post=patcher.start()
        self.addCleanup(patcher.stop)
        self.post.return_value.status_code=200
        self.post.return_value.json.return_value={'choices':[{'finish_reason':'stop','message':{'content':'  光谱  '}}]}
        self.translate=runpy.run_path(str(Path(__file__).with_name('reader.pyw')))['translate']

    def test_default_and_directions(self):
        self.assertEqual(ds.translate_deepseek('spectrum','zh-CN','ds-test'),'光谱')
        self.post.assert_called_once()
        args,opts=self.post.call_args
        self.assertEqual(args[0],'https://api.deepseek.com/chat/completions')
        self.assertFalse(opts['allow_redirects'])
        self.assertEqual(opts['headers']['Authorization'],'Bearer ds-test')
        body=opts['json']
        self.assertEqual(body['model'],'deepseek-flash')
        self.assertEqual(body['thinking']['type'],'disabled')
        self.assertEqual(body['messages'][1]['content'],'spectrum')
        self.assertIn('简体中文',body['messages'][0]['content'])
        self.translate(dict(engine='deepseek',text='论文',lang='en',key='ds-test',model='deepseek-v4-pro'))
        self.assertIn('English',self.post.call_args.kwargs['json']['messages'][0]['content'])
        self.assertEqual(self.post.call_args.kwargs['json']['model'],'deepseek-v4-pro')

    def test_no_key_crossover(self):
        with patch.dict(os.environ,{'OPENAI_API_KEY':'other'}):
            with self.assertRaisesRegex(ValueError,'DeepSeek API Key'):
                self.translate(dict(engine='deepseek',text='paper',lang='zh-CN'))
        with self.assertRaises(ValueError):
            self.translate(dict(engine='unsupported',text='paper',lang='zh-CN',key='wrong'))
        self.post.assert_not_called()
        with patch.dict(os.environ,{'DEEPSEEK_API_KEY':'system-example'}):
            with self.assertRaisesRegex(ValueError,'DeepSeek API Key'):
                ds.translate_deepseek('test','en')
            self.post.assert_not_called()
            ds.translate_deepseek('test','en','file-example')
            self.assertEqual(self.post.call_args.kwargs['headers']['Authorization'],'Bearer file-example')

    def test_reject_bad_input(self):
        for text,key,model in [('','a',''),('x'*5001,'a',''),('x','bad key',''),('x','a','wrong')]:
            with self.assertRaises(ValueError):
                ds.translate_deepseek(text,'en',key,model)
        self.post.assert_not_called()

    def test_safe_failures(self):
        for code in [301,400,401,402,403,429,500,503]:
            self.post.reset_mock()
            self.post.return_value.status_code=code
            with self.assertRaisesRegex(ValueError,str(code)):
                ds.translate_deepseek('test','en','mock')
            self.post.assert_called_once()
        self.post.side_effect=requests.Timeout('should not appear')
        with self.assertRaisesRegex(ValueError,'超时'):
            ds.translate_deepseek('test','en','mock')

    def test_incomplete_replies(self):
        for obj in [{}, {'choices':[]}, {'choices':[{'message':{'content':'partial'}}]},
                    {'choices':[{'message':{'content':'partial'},'finish_reason':'length'}]}]:
            self.post.return_value.json.return_value=obj
            with self.assertRaises(ValueError):
                ds.translate_deepseek('test','en','mock')


if __name__=='__main__':
    unittest.main()

